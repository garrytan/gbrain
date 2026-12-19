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
 * 4. Protects: a Rust entity seed refused on one of the four known missing capabilities (raw_sql, facts, pages,
 *    access_control) updates the standing issue and its body names the capability; a seed refused on any other
 *    capability, or with no capability named, opens a new issue.
 *    Regression: the real CI seed refusals (raw_sql on CLI, access_control on MCP) opening a new issue every night.
 * 5. Protects: a run whose one failure is the Rust import refused on a missing capability comments on the
 *    lowest-numbered OPEN pre-gate issue filed for that same refusal, or opens one issue that the next identical run
 *    comments on; the same refusal beside any other failure still opens a new issue, and a closed issue is never
 *    updated or commented on.
 *    Regression: the replaceDerivedAliases (pages) import refusal opening a duplicate issue every night (Dec 11-13).
 * Existing coverage: none; the script is new.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { KNOWN_GAP, KNOWN_TITLE, fileIssue, type RunFacts } from '../../scripts/engine-pregate-issue.ts';
import { RUST_IMPORT_GAP } from '../../scripts/engine-pregate.ts';
import type { GitHubClient, Issue } from '../../scripts/lib/gh-issue.ts';

const ROOT = join(import.meta.dir, '../..');
const REPO = 'garrytan/gbrain';
const ARMS = ['keyword', 'vector', 'hybrid'] as const;
const metrics = { p_at_5: 0.2, r_at_5: 0.8, mrr: 0.7, ndcg_at_5: 0.7 };
const step = { status: 'pass', detail: '' };

/** A PGLite or Postgres engine as a clean master run reports it (run 47457037333): 48 questions, 44 scoreable. */
const cleanEngine = (engine: string) => ({
  engine, ran: true, init_path: `gbrain init --${engine}`, init: step,
  import_smoke: { import: step, get: step, search: step, list: step, pages_listed: 20, ms: 4000 },
  verbs: {
    cli: { seeded: true, ms: 1, cases: [...Array.from({ length: 31 }, (_, i) => ({ case: `c${i}`, verb: 'recall', status: 'pass', detail: '' })), { case: 'fence', verb: 'recall', status: 'expected-difference', detail: 'CLI transport is trusted' }] },
    mcp: { seeded: true, ms: 1, cases: Array.from({ length: 32 }, (_, i) => ({ case: `c${i}`, verb: 'recall', status: 'pass', detail: '' })) },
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
/** A seed error shaped like the ones CI records today: the CLI's JSON error output, as one string. */
const seedJson = (member: string, capability: string) => JSON.stringify({
  error: 'engine_capability_missing', code: 'engine_capability_missing',
  message: `This brain's engine does not support ${member} yet (it needs the ${capability} capability), so nothing ran.`,
  detail: `member=${member} capability=${capability} outcome=none written=nothing`,
}, null, 2);

/** The report of a run that failed only on the known gap, shaped like master's run 47457037333. */
const knownReport = () => ({
  schema: 'engine-pregate/1',
  addon: { present: true },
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

  test('a run that failed only on the known Rust refusal updates the one standing known-red issue', async () => {
    const f = fakeClient([{ ...standing, number: 52 }, standing]);
    const filed = await fileIssue(f.client, knownRun(), 7, REPO);
    expect(filed).toMatchObject({ action: 'update', issue: 41, title: KNOWN_TITLE, reasons: [] });
    expect(f.created()).toEqual([]);
    expect(f.patched()).toEqual(['repos/{repo}/issues/41']);
    expect(f.calls.some(c => c.path.endsWith('/comments'))).toBe(false);
    // With no standing issue open, the known gap opens it once.
    const none = fakeClient([]);
    expect((await fileIssue(none.client, knownRun(), 7, REPO)).action).toBe('create');
    expect(none.created()).toEqual([KNOWN_TITLE]);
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

  test('a Rust entity seed that failed for any reason but a known-capability refusal opens a new issue', async () => {
    const withRust = (change: (v: ReturnType<typeof rustVerbs>) => void) => {
      const r = knownReport();
      return { ...r, engines: r.engines.map(e => (e.engine === 'rust' ? { ...e, verbs: (() => { const v = rustVerbs(); change(v); return v; })() } : e)) };
    };
    // The seed's skips (entity checks) look the same whatever made the seed fail, so the seed's own error decides.
    await expectNewIssueEachTime('rust cli seed internal error', knownRun(withRust(v => { v.cli.seed_error = 'internal_error: put_page threw TypeError'; })), /rust cli entity seed failed for a reason outside the known gap \(raw_sql, facts, pages, access_control\); capability named: none: internal_error/);
    await expectNewIssueEachTime('rust cli seed failed with no recorded error', knownRun(withRust(v => { delete (v.cli as { seed_error?: string }).seed_error; })), /rust cli entity seed failed for a reason outside the known gap \(raw_sql, facts, pages, access_control\); capability named: none: no seed error recorded/);
    // A seed that did not fail yet left the entity checks skipped (pending or not committed) is not the known gap either.
    await expectNewIssueEachTime('rust mcp seed ok but entity skipped', knownRun(withRust(v => { v.mcp.seeded = true; delete (v.mcp as { seed_error?: string }).seed_error; })), /rust mcp verb suite skipped its entity checks although its seed did not fail/);
  });

  /** The known report with each Rust suite's seed error replaced (undefined keeps the default pages refusal). */
  const withSeeds = (cli?: string, mcp?: string) => {
    const r = knownReport();
    return { ...r, engines: r.engines.map(e => (e.engine === 'rust' ? { ...e, verbs: (() => { const v = rustVerbs(); if (cli !== undefined) v.cli.seed_error = cli; if (mcp !== undefined) v.mcp.seed_error = mcp; return v; })() } : e)) };
  };
  /** Files one run against the standing issue; returns what it did and the body it sent. */
  async function fileAgainstStanding(report: unknown) {
    const f = fakeClient([standing]);
    const filed = await fileIssue(f.client, knownRun(report), 7, REPO);
    const sent = f.calls.find(c => c.method === 'PATCH' || (c.method === 'POST' && c.path === 'repos/{repo}/issues'));
    return { filed, created: f.created(), patched: f.patched(), body: String(sent?.body?.body ?? '') };
  }

  test('a Rust CLI entity seed refused on the raw_sql capability updates the standing known-red issue, and the body names raw_sql', async () => {
    const got = await fileAgainstStanding(withSeeds(seedJson('executeRaw', 'raw_sql')));
    expect(got.filed).toMatchObject({ action: 'update', issue: 41, reasons: [] });
    expect({ created: got.created, patched: got.patched }).toEqual({ created: [], patched: ['repos/{repo}/issues/41'] });
    expect(got.body).toContain('- Rust cli entity seed refused: it needs the raw_sql capability.');
    expect(got.body).toContain('- Rust mcp entity seed refused: it needs the pages capability.');
  });

  test('a Rust MCP entity seed refused on the access_control capability updates the standing known-red issue, and the body names access_control', async () => {
    const got = await fileAgainstStanding(withSeeds(undefined, seedJson('put_page for a remote caller', 'access_control')));
    expect(got.filed).toMatchObject({ action: 'update', issue: 41, reasons: [] });
    expect({ created: got.created, patched: got.patched }).toEqual({ created: [], patched: ['repos/{repo}/issues/41'] });
    expect(got.body).toContain('- Rust mcp entity seed refused: it needs the access_control capability.');
    // Both refusals together, as the scheduled runs report them today.
    const both = await fileAgainstStanding(withSeeds(seedJson('executeRaw', 'raw_sql'), seedJson('put_page for a remote caller', 'access_control')));
    expect(both.filed).toMatchObject({ action: 'update', issue: 41, reasons: [] });
    expect(both.body).toContain('- Rust cli entity seed refused: it needs the raw_sql capability.');
    expect(both.body).toContain('- Rust mcp entity seed refused: it needs the access_control capability.');
  });

  test('a Rust entity seed refused on a capability outside the known four opens a new issue whose body names that capability', async () => {
    await expectNewIssueEachTime('rust cli seed refused on an unknown capability', knownRun(withSeeds(seedJson('putPage', 'example_widgets'))),
      /rust cli entity seed failed for a reason outside the known gap \(raw_sql, facts, pages, access_control\); capability named: example_widgets: /);
    // A known capability next to an unknown one is still not the known gap.
    const mixed = `${seedJson('executeRaw', 'raw_sql')}\n${seedJson('putPage', 'example_widgets')}`;
    await expectNewIssueEachTime('rust mcp seed names a known and an unknown capability', knownRun(withSeeds(undefined, mixed)),
      /rust mcp entity seed failed for a reason outside the known gap \(raw_sql, facts, pages, access_control\); capability named: raw_sql, example_widgets: /);
  });

  test('a Rust entity seed refusal that names no capability opens a new issue', async () => {
    const none = JSON.stringify({ error: 'engine_capability_missing', code: 'engine_capability_missing', message: "This brain's engine refused put_page, so nothing ran." }, null, 2);
    await expectNewIssueEachTime('rust cli seed refusal with no capability', knownRun(withSeeds(none)),
      /rust cli entity seed failed for a reason outside the known gap \(raw_sql, facts, pages, access_control\); capability named: none: .*refused put_page/);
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

/** The import refusal master's scheduled runs report since the Rust engine moved past persistence_journal. */
const ALIAS_REFUSAL = "the brain did not work: import refuse: engine_capability_missing: This brain's engine does not support replaceDerivedAliases yet (it needs the pages capability), so nothing ran.";
/** A run whose one failure is a Rust import refused on a capability (PGLite, Postgres and the Rust verb suites clean). */
const importRefusedRun = (detail = ALIAS_REFUSAL): RunFacts => {
  const r = knownReport();
  // Retrieval stops on the same refusal at its first import, as in the real run's report.
  const lme = { questions: 48, answered: 1, errors: 1, first_error: `gbrain import: ${detail.replace(/^.*import refuse: /, '')}`, stopped_early: 'stopped after question 1: the engine refused the import', degraded: {}, arms: {} };
  // The smoke steps after the refused import refuse too, each on a capability of its own (run 49088866317).
  const refuse = { status: 'refuse', detail: "engine_capability_missing: This brain's engine does not support listPages yet (it needs the pages capability), so nothing ran." };
  const import_smoke = { import: { status: 'refuse', detail: detail.replace(/^.*import refuse: /, '') }, get: { status: 'refuse', detail: 'Error [page_not_found]: Page not found: people/alice-example | Fix: Check the slug or use --fuzzy | Docs: https://github.com/garrytan/gbrain/blob/master/docs/guides/error-codes.md#page_not_found' }, search: refuse, list: { status: 'refuse', detail: "engine_capability_missing: This brain's engine does not support listPages (option listColumnsOnly) yet (it needs the pages capability), so nothing ran." } };
  return knownRun({ ...r, rust: { status: 'fail', detail }, engines: r.engines.map(e => (e.engine === 'rust' ? { ...e, lme, import_smoke } : e)) });
};
/** The body the router wrote for such a run on Dec 11, 12 and 13 (issues 11432, 11503, 11688). */
const trackerBody = (detail = ALIAS_REFUSAL) => [
  'Scheduled run: https://github.com/garrytan/gbrain/actions/runs/48747975758', '', `Rust: fail. ${detail}`, '',
  'The report does not show a run that failed only on the known Rust gap:', '', `- Rust: fail: ${detail}`, '',
  "The report is in the run's `engine-pregate` artifact. Re-check: `gh workflow run engine-pregate-nightly.yml --ref master`.",
].join('\n');
const redIssue = (number: number, state: 'open' | 'closed', body = trackerBody()): Issue =>
  ({ number, title: `Nightly red: Engine pre-gate nightly (run ${number})`, state, body, labels: [{ name: 'nightly-red' }, { name: 'agent-filed' }, { name: 'engine-pregate' }] }) as Issue;

/** A GitHub stand-in that keeps the issues it holds and serves label listings, closed issues included when the API
 * would leave them out, so the router's own state check is what keeps a closed issue untouched. */
function issueStore(issues: Issue[]) {
  const all = [...issues];
  const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const client: GitHubClient = {
    async request<T>(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<T> {
      calls.push({ method, path, body: body as Record<string, unknown> });
      const label = /[?&]labels=([^&]+)/.exec(path)?.[1];
      if (method === 'GET' && label) {
        // Newest first and paged, as the API serves it: a caller that stops early never sees the older issues.
        const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
        const per = Number(/[?&]per_page=(\d+)/.exec(path)?.[1] ?? 30);
        const hits = all.filter(i => (i.labels ?? []).some(l => (typeof l === 'string' ? l : l.name) === decodeURIComponent(label))).sort((a, b) => b.number - a.number);
        return hits.slice((page - 1) * per, page * per) as T;
      }
      if (method === 'POST' && path === 'repos/{repo}/issues') {
        const b = body as { title: string; body: string; labels: string[] };
        const made = { number: 12000 + all.length, title: b.title, body: b.body, state: 'open', labels: b.labels.map(name => ({ name })) } as Issue;
        all.push(made);
        return made as T;
      }
      const one = method === 'GET' ? /^repos\/\{repo\}\/issues\/(\d+)$/.exec(path) : null;
      if (one) return all.find(i => i.number === Number(one[1])) as T;
      if (method === 'GET') throw new Error(`unexpected GET ${path}`);
      return {} as T;
    },
  };
  const created = () => calls.filter(c => c.method === 'POST' && c.path === 'repos/{repo}/issues').map(c => String(c.body!.title));
  const commented = () => calls.filter(c => c.method === 'POST' && c.path.endsWith('/comments')).map(c => Number(/issues\/(\d+)\/comments$/.exec(c.path)![1]));
  const patched = () => calls.filter(c => c.method === 'PATCH').map(c => c.path);
  const touched = (n: number) => calls.some(c => c.method !== 'GET' && new RegExp(`issues/${n}(/|$)`).test(c.path));
  return { client, calls, created, commented, patched, touched };
}

describe('engine pre-gate issue routing: one open issue per repeated Rust import refusal', () => {
  test('a closed issue is never updated or commented on, on either path', async () => {
    // Same body as the open tracker, closed as not planned (11317) and as a duplicate (11381).
    const s = issueStore([redIssue(11317, 'closed'), redIssue(11381, 'closed')]);
    const filed = await fileIssue(s.client, importRefusedRun(), 7, REPO);
    expect(filed.action).toBe('create');
    expect([s.touched(11317), s.touched(11381)]).toEqual([false, false]);
    // A closed known-red issue is not the standing issue either, even if a listing returns it.
    const k = issueStore([{ ...standing, number: 11317, state: 'closed' }]);
    expect((await fileIssue(k.client, knownRun(), 7, REPO)).action).toBe('create');
    expect(k.touched(11317)).toBe(false);
    expect(k.created()).toEqual([KNOWN_TITLE]);
  });

  test('a run refused at import on replaceDerivedAliases (pages) comments on the open tracker 11432 and opens no new issue', async () => {
    const s = issueStore([redIssue(11317, 'closed'), redIssue(11381, 'closed'), redIssue(11432, 'open'), redIssue(11503, 'open'), redIssue(11688, 'open')]);
    const filed = await fileIssue(s.client, importRefusedRun(), 49100000000, REPO);
    expect(filed).toMatchObject({ action: 'comment', issue: 11432 });
    expect({ created: s.created(), patched: s.patched(), commented: s.commented() }).toEqual({ created: [], patched: [], commented: [11432] });
    const comment = String(s.calls.find(c => c.path.endsWith('/comments'))!.body!.body);
    expect(comment).toContain('https://github.com/garrytan/gbrain/actions/runs/49100000000');
    expect(comment).toContain('replaceDerivedAliases');
    // A dry run says the same and writes nothing.
    const d = issueStore([redIssue(11432, 'open')]);
    expect(await fileIssue(d.client, importRefusedRun(), 8, REPO, true)).toMatchObject({ action: 'comment', issue: 11432 });
    expect(d.calls.filter(c => c.method !== 'GET')).toEqual([]);
  });

  test('a refusal no open issue tracks opens exactly one issue, and the next identical run comments on it', async () => {
    const other = "the brain did not work: import refuse: engine_capability_missing: This brain's engine does not support upsertChunks yet (it needs the chunks capability), so nothing ran.";
    const s = issueStore([redIssue(11432, 'open')]);
    const first = await fileIssue(s.client, importRefusedRun(other), 7, REPO);
    expect(first.action).toBe('create');
    expect(s.created()).toEqual(['Nightly red: Engine pre-gate nightly (run 7)']);
    const second = await fileIssue(s.client, importRefusedRun(other), 8, REPO);
    expect(second).toMatchObject({ action: 'comment', issue: first.issue });
    expect({ created: s.created().length, commented: s.commented(), touched11432: s.touched(11432) }).toEqual({ created: 1, commented: [first.issue!], touched11432: false });
  });

  test('the same refusal next to any other failure still opens a new issue every time', async () => {
    const r = (importRefusedRun().report as ReturnType<typeof knownReport>);
    const facts = knownRun({ ...r, engines: r.engines.map(e => (e.engine === 'postgres' ? { ...e, error: 'cli_timeout: x' } : e)) });
    const s = issueStore([redIssue(11432, 'open')]);
    await fileIssue(s.client, facts, 7, REPO);
    await fileIssue(s.client, facts, 8, REPO);
    expect({ created: s.created().length, commented: s.commented(), touched11432: s.touched(11432) }).toEqual({ created: 2, commented: [], touched11432: false });
  });

  test('the same refusal next to an independent Rust retrieval failure opens a new issue every time', async () => {
    const r = (importRefusedRun().report as ReturnType<typeof knownReport>);
    const refusedRetrieval = { questions: 48, answered: 1, errors: 1, first_error: `gbrain import: ${ALIAS_REFUSAL.replace(/^.*import refuse: /, '')}`, stopped_early: 'stopped after question 1: the engine refused the import', degraded: {}, arms: {} };
    const withLme = (change: Record<string, unknown>) => knownRun({
      ...r, engines: r.engines.map(e => (e.engine === 'rust' ? { ...e, lme: { ...refusedRetrieval, ...change } } : e)),
    });
    // The retrieval refusal alone, shaped like the real run, is the same refusal: it comments.
    const same = issueStore([redIssue(11432, 'open')]);
    expect((await fileIssue(same.client, withLme({}), 6, REPO)).action).toBe('comment');
    const cases: Array<[string, Record<string, unknown>]> = [
      ['another retrieval error', { first_error: 'cli_timeout: retrieval import timed out' }],
      ['a different refused capability', { first_error: "gbrain import: engine_capability_missing: This brain's engine does not support upsertChunks yet (it needs the chunks capability), so nothing ran." }],
      ['more than the one refused import', { errors: 2 }],
      ['another stop', { stopped_early: 'stopped after question 1: the run timed out' }],
      ['a cleanup failure', { cleanup_errors: ['could not remove the scratch brain'] }],
      ['an embedding-phase capability error rather than the import', { first_error: "embed: engine_capability_missing: This brain's engine does not support replaceDerivedAliases yet (it needs the pages capability), so nothing ran." }],
      ['no early stop recorded', { stopped_early: undefined }],
      ['an arm degraded on an earlier question', { degraded: { vector: 1 } }],
      ['an arm that scored', { arms: { keyword: metrics } }],
    ];
    for (const [why, change] of cases) {
      const s = issueStore([redIssue(11432, 'open')]);
      const facts = withLme(change);
      await fileIssue(s.client, facts, 7, REPO);
      await fileIssue(s.client, facts, 8, REPO);
      expect({ why, created: s.created().length, commented: s.commented() }).toEqual({ why, created: 2, commented: [] });
    }
    // A run with no retrieval report at all is no proof that retrieval was only refused.
    const none = issueStore([redIssue(11432, 'open')]);
    await fileIssue(none.client, knownRun({ ...r, engines: r.engines.map(e => (e.engine === 'rust' ? { ...e, lme: undefined } : e)) }), 7, REPO);
    expect({ created: none.created().length, commented: none.commented() }).toEqual({ created: 1, commented: [] });
  });

  test('an open tracker older than the newest 300 labeled issues is still found', async () => {
    // Other failures open an issue every night, so many newer engine-pregate issues can sit above the tracker.
    const newer = Array.from({ length: 305 }, (_, i) => redIssue(20000 + i, 'open', trackerBody("the brain did not work: import refuse: engine_capability_missing: This brain's engine does not support upsertChunks yet (it needs the chunks capability), so nothing ran.")));
    const s = issueStore([redIssue(11432, 'open'), ...newer]);
    expect(await fileIssue(s.client, importRefusedRun(), 9, REPO)).toMatchObject({ action: 'comment', issue: 11432 });
    expect({ created: s.created(), commented: s.commented() }).toEqual({ created: [], commented: [11432] });
  });

  test('a tracker that closed after the listing, or refuses the comment, is not commented on and the run opens a new issue', async () => {
    // The listing says open; the re-read says closed.
    const a = issueStore([redIssue(11432, 'open')]);
    const closed: GitHubClient = { request: async (m, p, b) => (m === 'GET' && p.endsWith('/issues/11432') ? ({ number: 11432, state: 'closed' } as never) : a.client.request(m, p, b)) };
    expect((await fileIssue(closed, importRefusedRun(), 7, REPO)).action).toBe('create');
    expect({ commented: a.commented(), created: a.created().length }).toEqual({ commented: [], created: 1 });
    // The tracker was deleted between the read and the comment.
    const b = issueStore([redIssue(11432, 'open')]);
    const gone: GitHubClient = { request: async (m, p, body) => { if (m === 'POST' && p.endsWith('/comments')) throw new Error('404 Not Found'); return b.client.request(m, p, body); } };
    expect((await fileIssue(gone, importRefusedRun(), 8, REPO)).action).toBe('create');
    expect(b.created().length).toBe(1);
  });

  test('a Rust smoke step that crashed beside the refused import opens a new issue every time', async () => {
    const r = (importRefusedRun().report as ReturnType<typeof knownReport>);
    const base = r.engines.find(e => e.engine === 'rust') as unknown as { import_smoke: Record<string, unknown> };
    const withSmoke = (step: string, status: string) => knownRun({
      ...r, engines: r.engines.map(e => (e.engine === 'rust' ? { ...e, import_smoke: { ...base.import_smoke, [step]: { status, detail: 'exited with code 139' } } } : e)),
    });
    for (const [step, status] of [['search', 'fail'], ['get', 'fail'], ['list', 'fail'], ['search', 'pass'], ['search', 'refuse'], ['get', 'refuse'], ['list', 'refuse']] as const) {
      const s = issueStore([redIssue(11432, 'open')]);
      const facts = withSmoke(step, status);
      await fileIssue(s.client, facts, 7, REPO);
      await fileIssue(s.client, facts, 8, REPO);
      expect({ step, status, created: s.created().length, commented: s.commented() }).toEqual({ step, status, created: 2, commented: [] });
    }
  });

  test('a tracker lookup that never answers opens the run its own issue within the lookup limit', async () => {
    const s = issueStore([]);
    const hung: GitHubClient = { request: (m, p, b) => (m === 'GET' && p.includes('labels=engine-pregate') ? new Promise<never>(() => {}) : s.client.request(m, p, b)) };
    const filed = await fileIssue(hung, importRefusedRun(), 7, REPO, false, 20);
    expect({ action: filed.action, created: s.created().length, commented: s.commented() }).toEqual({ action: 'create', created: 1, commented: [] });
  });

  test('a comment on the open tracker that never answers opens the run its own issue within the lookup limit', async () => {
    // Without a limit the nightly issue job runs into its own timeout and files nothing, so a red night goes silent.
    const s = issueStore([redIssue(11432, 'open')]);
    const stalled: GitHubClient = { request: (m, p, b) => (m === 'POST' && p.endsWith('/comments') ? new Promise<never>(() => {}) : s.client.request(m, p, b)) };
    const started = performance.now();
    const filed = await fileIssue(stalled, importRefusedRun(), 7, REPO, false, 20);
    expect(performance.now() - started).toBeLessThan(1000);
    expect({ action: filed.action, created: s.created().length, touched: s.patched() }).toEqual({ action: 'create', created: 1, touched: [] });
  }, 2000);

  test('a tracker listing or re-read that fails opens the run its own issue', async () => {
    const listing = issueStore([redIssue(11432, 'open')]);
    const noList: GitHubClient = { request: (m, p, b) => (m === 'GET' && p.includes('labels=engine-pregate') ? Promise.reject(new Error('502 Bad Gateway')) : listing.client.request(m, p, b)) };
    expect((await fileIssue(noList, importRefusedRun(), 7, REPO)).action).toBe('create');
    expect({ created: listing.created().length, commented: listing.commented() }).toEqual({ created: 1, commented: [] });
    const reread = issueStore([redIssue(11432, 'open')]);
    const noReread: GitHubClient = { request: (m, p, b) => (m === 'GET' && p.endsWith('/issues/11432') ? Promise.reject(new Error('502 Bad Gateway')) : reread.client.request(m, p, b)) };
    expect((await fileIssue(noReread, importRefusedRun(), 8, REPO)).action).toBe('create');
    expect({ created: reread.created().length, commented: reread.commented() }).toEqual({ created: 1, commented: [] });
  });
});
