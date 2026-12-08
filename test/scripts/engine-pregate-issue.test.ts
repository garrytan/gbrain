/**
 * scripts/engine-pregate-issue.ts: the issue a red scheduled Engine pre-gate run files.
 *
 * 1. Protects: the standing `Nightly known-red` issue is updated (and opened once when none is open) only when the
 *    report proves the run failed on the known Rust persistence_journal refusal alone: no Rust verb check gave a wrong
 *    answer, and PGLite and Postgres ran with
 *    no verb-suite error and every search arm present, scored on every question and not degraded.
 *    Regression: a PGLite or Postgres failure hidden under the standing known-red issue (a false green).
 * 2. Protects: anything else (a verb-suite error, a degraded or missing arm, a missing or unreadable report, an addon
 *    build break, a timed-out job) opens a NEW issue every time and never touches an existing one.
 *    Regression: a new failure deduped into, or adopted by, an older issue.
 * 3. Protects: nightly-watch does not watch this workflow and the shared known-red file has no pre-gate row, so the
 *    shared nightly-red script behaves as on master for every other nightly.
 * Existing coverage: none; the script is new.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { KNOWN_GAP, KNOWN_TITLE, fileIssue, type RunFacts } from '../../scripts/engine-pregate-issue.ts';
import { RUST_IMPORT_GAP, rustStatus, type EngineReport } from '../../scripts/engine-pregate.ts';
import { RESPONSE_SCHEMAS } from '../../src/core/verbs.ts';
import { CONFORMANCE_CASES } from '../../src/core/verbs/conformance-fixtures.ts';
import type { GitHubClient, Issue } from '../../scripts/lib/gh-issue.ts';

const ROOT = join(import.meta.dir, '../..');
const REPO = 'garrytan/gbrain';
const ARMS = ['keyword', 'vector', 'hybrid'] as const;
const metrics = { p_at_5: 0.2, r_at_5: 0.8, mrr: 0.7, ndcg_at_5: 0.7 };
const step = { status: 'pass', detail: '' };
/** The 32 conformance checks each surface reports, by name, and the CLI's expected answer on the fence case. */
const CHECKS = [...Object.keys(RESPONSE_SCHEMAS).map(v => `tools/list advertises ${v}`), 'synthesize is marked expensive ([EXPENSIVE prefix)', ...CONFORMANCE_CASES.map(c => c.name)];
const FENCE = CONFORMANCE_CASES.find(c => /never leaks private facts to remote callers/.test(c.name))!.name;
const TRUSTED_FENCE = 'CLI transport is trusted: card.open_threads: must not contain "PRIVATE-SENTINEL"';
const IMPORT_REFUSAL = "engine_capability_missing: This brain's engine does not support readLedgerSource yet (it needs the persistence_journal capability), so nothing ran.";

/** A PGLite or Postgres engine as a clean master run reports it (run 47457037333): 48 questions, 44 scoreable. */
const cleanEngine = (engine: string) => ({
  engine, ran: true, init_path: `gbrain init --${engine}`, init: step,
  import_smoke: { import: step, get: step, search: step, list: step, pages_listed: 20, ms: 4000 },
  verbs: {
    cli: { seeded: true, ms: 1, cases: CHECKS.map(c => (c === FENCE ? { case: c, verb: 'entity', status: 'expected-difference', detail: TRUSTED_FENCE } : { case: c, verb: 'recall', status: 'pass', detail: '' })) },
    mcp: { seeded: true, ms: 1, cases: CHECKS.map(c => ({ case: c, verb: 'recall', status: 'pass', detail: '' })) },
  },
  lme: { questions: 48, answered: 48, scored: 44, scoreable: 44, all_arms: 44, errors: 0, degraded: {}, arms: Object.fromEntries(ARMS.map(a => [a, metrics])), ms: 1 },
  ms: 1,
});

const rustCases = (n: number) => [
  ...Array.from({ length: n }, (_, i) => ({ case: `c${i}`, verb: 'recall', status: 'pass', detail: '' })),
  { case: 'remember', verb: 'remember', status: 'refuse', detail: "unavailable: This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran." },
  { case: 'forget', verb: 'forget', status: 'refuse', detail: 'not_found: No fact with id "MISSING-ID-fact2".' },
  { case: 'entity', verb: 'entity', status: 'skip', detail: 'entity seed is unavailable or has not committed' },
];
/** The known gap's seed: the Rust engine refuses the conformance put_page because it lacks the pages capability. */
const SEED_REFUSAL = "engine_capability_missing: This brain's engine does not support putPage yet (it needs the pages capability), so nothing ran.";
const rustVerbs = () => ({ cli: { seeded: false, seed_error: SEED_REFUSAL, ms: 1, cases: rustCases(16) }, mcp: { seeded: false, seed_error: SEED_REFUSAL, ms: 1, cases: rustCases(8) } });

/** The report of a run that failed only on the known gap, shaped like master's run 47457037333. */
const knownReport = () => ({
  schema: 'engine-pregate/1',
  addon: { present: true },
  sample: { questions: 48 },
  rust: { status: 'fail', detail: 'the brain did not work: import refuse: engine_capability_missing: persistence_journal', expected: KNOWN_GAP },
  engines: [
    cleanEngine('pglite'),
    cleanEngine('postgres'),
    // Rust verb checks refuse where the engine lacks a capability (master run 47500605365: 16 pass, 14 refuse, 2 skip).
    { engine: 'rust', ran: true, init: step, verbs: rustVerbs(), lme: { questions: 48, answered: 1, errors: 1, first_error: 'gbrain import: engine_capability_missing persistence_journal', stopped_early: 'stopped after question 1: the engine refused the import', degraded: {}, arms: {} }, ms: 1 },
  ],
});
const knownRun = (report: unknown = knownReport()): RunFacts => ({ result: 'failure', build: 'success', rustcheck: 'failure', report });

/** The known report with one PGLite or Postgres engine changed. */
function withEngine(kind: 'pglite' | 'postgres', change: (e: ReturnType<typeof cleanEngine>) => unknown) {
  const r = knownReport();
  return { ...r, engines: r.engines.map(e => (e.engine === kind ? change(structuredClone(e as ReturnType<typeof cleanEngine>)) : e)) };
}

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
  const posted = () => calls.filter(c => c.method === 'POST' && c.path === 'repos/{repo}/issues').map(c => String(c.body!.body));
  return { client, calls, created, patched, posted };
}

const standing: Issue = { number: 41, title: KNOWN_TITLE, state: 'open', labels: [{ name: 'known-red' }], body: 'old' } as Issue;

/** Two identical runs open two new issues, never read the open issues and never touch the standing one. */
async function expectNewIssueEachTime(why: string, facts: RunFacts, reason: RegExp) {
  const f = fakeClient([standing]);
  await fileIssue(f.client, facts, 7, REPO);
  await fileIssue(f.client, facts, 8, REPO);
  expect({ why, created: f.created() }).toEqual({ why, created: ['Nightly red: Engine pre-gate nightly (run 7)', 'Nightly red: Engine pre-gate nightly (run 8)'] });
  expect({ why, patched: f.patched(), reads: f.calls.filter(c => c.method === 'GET').length }).toEqual({ why, patched: [], reads: 0 });
  expect({ why, body: f.posted()[0] }).toEqual({ why, body: expect.stringMatching(reason) });
}

describe('engine pre-gate issue routing', () => {
  test('the known-gap text is the one scripts/engine-pregate.ts writes', () => {
    expect(KNOWN_GAP).toBe(RUST_IMPORT_GAP);
  });

  test('a producer-written report of the listed refusal alone updates the standing issue', async () => {
    const rust = structuredClone(cleanEngine('rust'));
    rust.verbs.cli.cases = rust.verbs.mcp.cases.map(c => ({ ...c }));
    rust.import_smoke.import = { status: 'refuse', detail: IMPORT_REFUSAL };
    const engines = [cleanEngine('pglite'), cleanEngine('postgres'), rust];
    // The Rust summary exactly as scripts/engine-pregate.ts writes it for these engines, not a hand-set marker.
    const report = { schema: 'engine-pregate/1', addon: { present: true }, sample: { questions: 48 }, engines, rust: rustStatus(engines as unknown as EngineReport[]) };
    expect(report.rust.status).toBe('fail');
    const f = fakeClient([standing]);
    expect(await fileIssue(f.client, knownRun(report), 7, REPO)).toMatchObject({ action: 'update', issue: 41, reasons: [] });
    // The same run with one more unlisted problem opens a new issue.
    const more = structuredClone(report); (more.engines[0] as any).import_smoke.list = { status: 'fail', detail: 'expected 20 pages, listed 19' };
    await expectNewIssueEachTime('an unlisted failure beside the listed refusal', knownRun(more), /pglite import_smoke list/);
    // A report with no refusal observed is no known gap, whatever its Rust summary says.
    await expectNewIssueEachTime('nothing refused', knownRun({ ...report, engines: [cleanEngine('pglite'), cleanEngine('postgres'), { ...structuredClone(rust), import_smoke: cleanEngine('rust').import_smoke }] }), /stale expected refusal/);
  });

  test('the router and the shared assessment agree: a zero degraded count is clean, a run off its sample is not', async () => {
    const exact = () => { const r = knownReport(); r.engines = [cleanEngine('pglite'), cleanEngine('postgres'), { ...cleanEngine('rust'), import_smoke: { ...cleanEngine('rust').import_smoke, import: { status: 'refuse', detail: IMPORT_REFUSAL } } }] as any; return r; };
    const zero = exact(); (zero.engines[0] as any).lme.degraded = { hybrid: 0 };
    expect(await fileIssue(fakeClient([standing]).client, knownRun(zero), 7, REPO)).toMatchObject({ action: 'update', issue: 41, reasons: [] });
    const small = exact(); small.sample = { questions: 96 };
    await expectNewIssueEachTime('engines ran a smaller sample than the run', knownRun(small), /retrieval incomplete/);
    const none = exact(); delete (none as any).sample;
    await expectNewIssueEachTime('no sample size in the report', knownRun(none), /retrieval incomplete/);
  });

  test('a malformed engine error opens a new issue instead of stopping the job', async () => {
    const r = knownReport();
    (r.engines[0] as any).error = { toString: null };
    await expectNewIssueEachTime('engine error object', knownRun(r), /pglite: did not complete/);
  });

  test('an exact known refusal alone updates the standing issue; capability-wide gaps open a new issue', async () => {
    const exact = knownReport();
    exact.engines = [cleanEngine('pglite'), cleanEngine('postgres'), { ...cleanEngine('rust'),
      import_smoke: { ...cleanEngine('rust').import_smoke, import: { status: 'refuse', detail: IMPORT_REFUSAL } } }];
    const f = fakeClient([{ ...standing, number: 52 }, standing]);
    const filed = await fileIssue(f.client, knownRun(exact), 7, REPO);
    expect(filed).toMatchObject({ action: 'update', issue: 41, title: KNOWN_TITLE, reasons: [] });
    expect(f.created()).toEqual([]);
    expect(f.patched()).toEqual(['repos/{repo}/issues/41']);
    expect(f.calls.some(c => c.path.endsWith('/comments'))).toBe(false);
    // With no standing issue open, the known gap opens it once.
    const none = fakeClient([]);
    expect((await fileIssue(none.client, knownRun(exact), 7, REPO)).action).toBe('create');
    expect(none.created()).toEqual([KNOWN_TITLE]);
    await expectNewIssueEachTime('broad capability matches are not exact approvals', knownRun(), /rust .*suite\/seed|rust import_smoke/);
  });

  test('a PGLite or Postgres verb-suite error opens a new issue', async () => {
    await expectNewIssueEachTime('postgres mcp suite stopped', knownRun(withEngine('postgres', e => { e.verbs.mcp = { ...e.verbs.mcp, error: 'cli_timeout: MCP recall ran over 180 s' } as typeof e.verbs.mcp; return e; })), /postgres mcp verb suite error: cli_timeout/);
    await expectNewIssueEachTime('pglite cli check refused', knownRun(withEngine('pglite', e => { e.verbs.cli.cases[3]!.status = 'refuse'; return e; })), /pglite cli verb suite: 1 check\(s\) not passing/);
    await expectNewIssueEachTime('pglite mcp check differs', knownRun(withEngine('pglite', e => { e.verbs.mcp.cases[0]!.status = 'differ'; return e; })), /pglite mcp verb suite: 1 check/);
    await expectNewIssueEachTime('postgres cli suite missing', knownRun(withEngine('postgres', e => { delete (e.verbs as Partial<typeof e.verbs>).cli; return e; })), /postgres cli verb suite did not run/);
  });

  test('a Rust verb check that gives a wrong answer, refuses for another reason or runs nothing next to the known refusal opens a new issue', async () => {
    const withRust = (change: (v: ReturnType<typeof rustVerbs>) => void) => {
      const r = knownReport();
      return { ...r, engines: r.engines.map(e => (e.engine === 'rust' ? { ...e, verbs: (() => { const v = rustVerbs(); change(v); return v; })() } : e)) };
    };
    await expectNewIssueEachTime('rust mcp check differs', knownRun(withRust(v => { v.mcp.cases[2]!.status = 'differ'; })), /rust mcp verb suite: 1 check\(s\) gave a wrong answer/);
    await expectNewIssueEachTime('rust cli check with no known status', knownRun(withRust(v => { v.cli.cases[0]!.status = 'crashed'; })), /rust cli verb suite: 1 check\(s\) gave a wrong answer/);
    await expectNewIssueEachTime('rust mcp refusal that is a tool error', knownRun(withRust(v => { v.mcp.cases[8]!.detail = 'internal_error: recall threw TypeError'; })), /rust mcp verb suite: 1 check\(s\) refused for a reason outside the known gap/);
    await expectNewIssueEachTime('rust cli suite with no checks', knownRun(withRust(v => { v.cli.cases = []; })), /rust cli verb suite passed 0 check\(s\), fewer than the 16 it passes today/);
    await expectNewIssueEachTime('rust mcp suite with a malformed check list', knownRun(withRust(v => { (v.mcp as { cases: unknown }).cases = 'oops'; })), /rust mcp verb suite passed 0 check\(s\), fewer than the 8 it passes today \(no check list\)/);
    await expectNewIssueEachTime('rust cli suite error', knownRun(withRust(v => { (v.cli as { error?: string }).error = 'transport closed'; })), /rust cli verb suite error: transport closed/);
    await expectNewIssueEachTime('rust cli suite missing', knownRun(withRust(v => { delete (v as Partial<typeof v>).cli; })), /rust cli verb suite did not run/);
  });

  test('a Rust refusal for a capability outside the known four, or fewer Rust passes than today, opens a new issue', async () => {
    const withRust = (change: (v: ReturnType<typeof rustVerbs>) => void) => {
      const r = knownReport();
      return { ...r, engines: r.engines.map(e => (e.engine === 'rust' ? { ...e, verbs: (() => { const v = rustVerbs(); change(v); return v; })() } : e)) };
    };
    // The capabilities the Rust engine lacks today are raw_sql, facts, pages and access_control. A passing verb that
    // starts to refuse for any other missing capability is a new regression, not the known gap.
    await expectNewIssueEachTime('rust mcp refusal for another capability', knownRun(withRust(v => { v.mcp.cases[3]!.status = 'refuse'; v.mcp.cases[3]!.detail = "engine_capability_missing: This brain's engine does not support recall yet (it needs the embeddings capability), so nothing ran."; })), /rust mcp verb suite: 1 check\(s\) refused for a reason outside the known gap/);
    // Today the Rust engine passes 16 CLI and 8 MCP checks; one fewer is a regression even when every other check refuses cleanly.
    await expectNewIssueEachTime('rust cli one pass fewer', knownRun(withRust(v => { v.cli.cases.shift(); })), /rust cli verb suite passed 15 check\(s\), fewer than the 16 it passes today/);
    await expectNewIssueEachTime('rust mcp one pass fewer', knownRun(withRust(v => { v.mcp.cases.shift(); })), /rust mcp verb suite passed 7 check\(s\), fewer than the 8 it passes today/);
  });

  test('a Rust entity seed that failed for any reason but the pages refusal opens a new issue', async () => {
    const withRust = (change: (v: ReturnType<typeof rustVerbs>) => void) => {
      const r = knownReport();
      return { ...r, engines: r.engines.map(e => (e.engine === 'rust' ? { ...e, verbs: (() => { const v = rustVerbs(); change(v); return v; })() } : e)) };
    };
    // The seed's skips (entity checks) look the same whatever made the seed fail, so the seed's own error decides.
    await expectNewIssueEachTime('rust cli seed internal error', knownRun(withRust(v => { v.cli.seed_error = 'internal_error: put_page threw TypeError'; })), /rust cli entity seed failed for a reason outside the known gap \(pages\): internal_error/);
    await expectNewIssueEachTime('rust mcp seed refused for another capability', knownRun(withRust(v => { v.mcp.seed_error = "engine_capability_missing: This brain's engine does not support putPage yet (it needs the raw_sql capability), so nothing ran."; })), /rust mcp entity seed failed for a reason outside the known gap/);
    await expectNewIssueEachTime('rust cli seed failed with no recorded error', knownRun(withRust(v => { delete (v.cli as { seed_error?: string }).seed_error; })), /rust cli entity seed failed for a reason outside the known gap \(pages\): no seed error recorded/);
    // A seed that did not fail yet left the entity checks skipped (pending or not committed) is not the known gap either.
    await expectNewIssueEachTime('rust mcp seed ok but entity skipped', knownRun(withRust(v => { v.mcp.seeded = true; delete (v.mcp as { seed_error?: string }).seed_error; })), /rust mcp verb suite skipped its entity checks although its seed did not fail/);
  });

  test('a verb check whose status is not a string opens a new issue instead of stopping the job', async () => {
    const odd = { toString: null } as unknown as string;
    await expectNewIssueEachTime('pglite check with an object status', knownRun(withEngine('pglite', e => { e.verbs.cli.cases[0]!.status = odd; return e; })), /pglite cli verb suite: 1 check\(s\) not passing/);
    const r = knownReport();
    const rust = { ...r, engines: r.engines.map(e => (e.engine === 'rust' ? { ...e, verbs: (() => { const v = rustVerbs(); v.mcp.cases[0]!.status = odd; return v; })() } : e)) };
    await expectNewIssueEachTime('rust check with an object status', knownRun(rust), /rust mcp verb suite: 1 check\(s\) gave a wrong answer/);
  });

  test('a degraded, missing or partly scored PGLite or Postgres search arm opens a new issue', async () => {
    await expectNewIssueEachTime('pglite hybrid degraded', knownRun(withEngine('pglite', e => { e.lme.degraded = { hybrid: 3 } as typeof e.lme.degraded; e.lme.all_arms = 41; return e; })), /pglite hybrid arm degraded on 3 question/);
    await expectNewIssueEachTime('postgres vector missing', knownRun(withEngine('postgres', e => { delete (e.lme.arms as Partial<typeof e.lme.arms>).vector; return e; })), /postgres retrieval has no vector score/);
    await expectNewIssueEachTime('postgres arms on fewer questions', knownRun(withEngine('postgres', e => { e.lme.all_arms = 40; return e; })), /scored every arm on 40 of 44/);
    await expectNewIssueEachTime('pglite no degraded count', knownRun(withEngine('pglite', e => { delete (e.lme as Partial<typeof e.lme>).degraded; return e; })), /pglite retrieval has no degraded count/);
  });

  test('a missing or unreadable report opens a new issue that says which', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pregate-issue-'));
    try {
      const run = (report: string) => Bun.spawnSync([process.execPath, '--no-env-file', join(ROOT, 'scripts/engine-pregate-issue.ts'), '--report', report,
        '--result', 'failure', '--build', 'success', '--rustcheck', 'failure', '--run-id', '7', '--repo', REPO, '--dry-run'],
        { env: { PATH: process.env.PATH ?? '', GH_TOKEN: 'dry-run-no-network' }, cwd: dir });
      const missing = run(join(dir, 'report.json'));
      expect(missing.exitCode).toBe(0);
      expect(missing.stdout.toString()).toMatch(/^\[engine-pregate-issue\] create Nightly red: Engine pre-gate nightly \(run 7\): no report\.json was found/);
      writeFileSync(join(dir, 'broken.json'), '{"engines": [');
      const broken = run(join(dir, 'broken.json'));
      expect(broken.exitCode).toBe(0);
      expect(broken.stdout.toString()).toMatch(/^\[engine-pregate-issue\] create Nightly red: Engine pre-gate nightly \(run 7\): report\.json is not readable JSON/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    await expectNewIssueEachTime('no report', { ...knownRun(null), reportProblem: 'no report.json was found (the run wrote none, or the artifact did not download)' }, /no report\.json was found/);
    await expectNewIssueEachTime('a report that is not an object', knownRun([knownReport()]), /report\.json is not a JSON object/);
  });

  test('every other failure opens a new issue too', async () => {
    const r = knownReport();
    const cases: Array<[string, RunFacts, RegExp]> = [
      ['addon build break', { ...knownRun({ ...r, addon: { present: false }, rust: { status: 'fail', detail: 'not run: the Rust addon is missing' } }), build: 'failure' }, /Rust addon build ended failure/],
      ['retrieval failure beside the known gap', knownRun({ ...r, rust: { status: 'fail', detail: 'import refuse; and, besides the known gap: retrieval failed: cli_timeout' } }), /besides the known gap/],
      ['another expected text', knownRun({ ...r, rust: { ...r.rust, expected: `${KNOWN_GAP}.` } }), /Rust: fail/],
      ['postgres stopped', knownRun(withEngine('postgres', e => ({ ...e, error: 'cli_timeout: x' }))), /postgres stopped: cli_timeout/],
      ['pglite retrieval error', knownRun(withEngine('pglite', e => { e.lme.errors = 1; return e; })), /pglite retrieval had 1 errored/],
      ['pglite import smoke', knownRun(withEngine('pglite', e => { e.import_smoke.get = { status: 'fail', detail: 'x' }; return e; })), /pglite import smoke get: fail/],
      ['postgres missing', knownRun({ ...r, engines: [r.engines[0], r.engines[2]] }), /postgres is missing from the report/],
      ['rust engine stopped', knownRun({ ...r, engines: [r.engines[0], r.engines[1], { ...r.engines[2], error: 'cli_timeout: y' }] }), /the Rust engine stopped: cli_timeout/],
      ['a step before the final check failed', { ...knownRun(), rustcheck: 'skipped' }, /final Rust check step ended skipped/],
      ['timed out', { ...knownRun(), result: 'cancelled' }, /pre-gate job ended cancelled/],
    ];
    for (const [why, facts, reason] of cases) await expectNewIssueEachTime(why, facts, reason);
  });

  test('the workflow runs the router after every red scheduled run, and nightly-watch does not watch the pre-gate', () => {
    const wf = loadYaml(readFileSync(join(ROOT, '.github/workflows/engine-pregate-nightly.yml'), 'utf8')) as {
      jobs: { pregate: { outputs: Record<string, string>; steps: Array<{ id?: string; name?: string }> }; issue: { if: string; needs: string; permissions: Record<string, string>; steps: Array<{ run?: string; uses?: string; 'continue-on-error'?: boolean }> } };
    };
    expect(wf.jobs.issue.needs).toBe('pregate');
    expect(wf.jobs.issue.if).toBe("always() && github.event_name == 'schedule' && needs.pregate.result != 'success'");
    expect(wf.jobs.issue.permissions).toEqual({ contents: 'read', issues: 'write' });
    expect(wf.jobs.pregate.outputs).toEqual({ build: '${{ steps.rustbuild.outcome }}', rustcheck: '${{ steps.rustcheck.conclusion }}' });
    // The final check is the last pregate step, so its failure means every step before it passed.
    expect(wf.jobs.pregate.steps.at(-1)!.id).toBe('rustcheck');
    // A missing artifact never skips the issue: the script then opens a new one.
    expect(wf.jobs.issue.steps.find(s => s.uses?.startsWith('actions/download-artifact@'))?.['continue-on-error']).toBe(true);
    expect(wf.jobs.issue.steps.at(-1)!.run).toContain('scripts/engine-pregate-issue.ts');
    const watch = loadYaml(readFileSync(join(ROOT, '.github/workflows/nightly-watch.yml'), 'utf8')) as { on: { workflow_run: { workflows: string[] } } };
    expect(watch.on.workflow_run.workflows).not.toContain('Engine pre-gate nightly');
    expect(readFileSync(join(ROOT, '.github/nightly-known-red.tsv'), 'utf8')).not.toContain('Engine pre-gate');
  });
});
