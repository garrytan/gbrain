#!/usr/bin/env bun
/**
 * Files the GitHub issue for a red scheduled Engine pre-gate nightly run (the workflow's `issue` job). Pre-gate only:
 * nightly-watch does not watch this workflow, so the shared nightly-red script never sees it.
 *
 *   bun scripts/engine-pregate-issue.ts --report <report.json> --result <pregate job result> --build <rustbuild outcome>
 *     --rustcheck <final check step conclusion> --run-id <id> --repo <owner/name> [--dry-run]
 *
 * An allow-list, two paths, nothing else:
 * - The standing `Nightly known-red` issue is updated (or opened, when none is open) ONLY when the report proves the
 *   run is otherwise fully clean: the report exists and parses, the one Rust failure is exactly the known
 *   persistence_journal import refusal, both Rust verb suites ran and passed at least as many checks as today (16
 *   CLI, 8 MCP) with no wrong answer (skips, and refusals that name raw_sql, facts, pages or access_control, are the
 *   gap's own consequence; any other refusal is not; the entity seed may fail only on a refusal that names one of those
 *   four capabilities, which the issue body records), and PGLite and Postgres each ran with no error, a passing import smoke test,
 *   both verb suites run with every check passing, and every search arm present, scored on every question and never
 *   degraded. See `knownOnlyProblems`.
 * - A run whose ONE failure is the Rust import refused on a missing capability (the `Rust:` line alone, with the
 *   detail exactly `import refuse: ... does not support <method> yet (it needs the <capability> capability)`, and
 *   everything else as clean as for the known gap) comments on the lowest-numbered OPEN `Nightly red` pre-gate issue
 *   whose one reason is that same refusal (same method, same capability). With no such open issue it opens one, which
 *   the next identical run then comments on. See `importRefusal`.
 * - Anything else, a missing or unreadable report included, opens a NEW issue every time. No adoption of an older
 *   issue, no auto-close: people close these issues.
 * A closed issue is never updated or commented on: the tracker is read again just before the comment, and when it has
 * closed, vanished or refuses the comment the run opens a new issue.
 */
import { existsSync, readFileSync } from 'node:fs';
import { commentIssue, createIssue, ensureLabel, inert, listLabeled, restClient, updateIssue, type GitHubClient, type Issue } from './lib/gh-issue.ts';

/** The exact `rust.expected` text scripts/engine-pregate.ts writes for the known gap (pinned equal by the test). */
export const KNOWN_GAP = 'Rust: import refused on master (engine_capability_missing persistence_journal) — expected until the Rust engine parts land';
export const WORKFLOW = 'Engine pre-gate nightly';
export const KNOWN_TITLE = `Nightly known-red: ${WORKFLOW}`;
export const LABELS = ['nightly-red', 'engine-pregate'];
/** The search arms every PGLite and Postgres question must score (scripts/engine-pregate.ts ARMS). */
export const ARMS = ['keyword', 'vector', 'hybrid'] as const;
/** Verb check results that count as clean on PGLite and Postgres; refuse, differ and skip do not. */
const CLEAN_VERB = new Set(['pass', 'expected-difference']);
/** What a Rust verb check may report beside the known gap: anything but a wrong answer (`differ`) or an unknown status. */
const RUST_VERB = new Set(['pass', 'expected-difference', 'refuse', 'skip']);
/** The capabilities the Rust engine lacks today. A Rust refusal belongs to the known gap only when it names one of
 * them, or when it is the not-found that follows because a refused seed step never produced the id (`MISSING-ID-` is
 * the conformance placeholder for an id no earlier step returned). Any other refusal, a tool error or a newly missing
 * capability included, is a new failure. */
const GAP_CAPABILITIES = ['raw_sql', 'facts', 'pages', 'access_control'];
const GAP_REFUSE = [new RegExp(`does not support .+ yet \\(it needs the (${GAP_CAPABILITIES.join('|')}) capability\\)`), /^not_found: No fact with id "MISSING-ID-[\w-]+"/];
/** The checks each Rust verb suite passes today; fewer is a regression hidden behind the refusals. */
const RUST_MIN_PASS: Record<string, number> = { cli: 16, mcp: 8 };
/** The conformance entity seed fails today only because the Rust engine lacks one of GAP_CAPABILITIES (CI shows
 * raw_sql on the CLI path and access_control on the MCP path). The checks that need the entity skip the same way
 * whatever made the seed fail, so the seed's own error decides: it must be a capability refusal, and every capability
 * it names must be in GAP_CAPABILITIES. */
const SEED_REFUSAL = /does not support .+ yet \(it needs the .+ capability\)/;
/** Every capability a seed error names as missing; empty when it is not a capability refusal. */
const seedCapabilities = (seedError: unknown): string[] =>
  typeof seedError === 'string' && SEED_REFUSAL.test(seedError) ? [...new Set([...seedError.matchAll(/it needs the ([^()]*?) capability/g)].map(m => m[1]!))] : [];
const isSeedGap = (named: string[]) => named.length > 0 && named.every(c => GAP_CAPABILITIES.includes(c));
const ENTITY_SEED_SKIP = 'entity seed is unavailable or has not committed';
/** A check's status, read only when it is a string: a malformed report must open an issue, not stop the job. */
const statusOf = (c: Obj | null): string | null => (typeof c?.status === 'string' ? c.status : null);
const REFUSED_OUTSIDE = `refused for a reason outside the known gap (${GAP_CAPABILITIES.join(', ')})`;
const rustCaseProblem = (c: Obj | null): string | null => {
  const status = statusOf(c);
  if (!status || !RUST_VERB.has(status)) return 'gave a wrong answer';
  if (status === 'refuse' && !GAP_REFUSE.some(re => re.test(typeof c?.detail === 'string' ? c.detail : ''))) return REFUSED_OUTSIDE;
  return null;
};

/** What the run handed over. `report` is the parsed report.json; `reportProblem` says why there is none. */
export interface RunFacts { result: string; build: string; rustcheck: string; report: unknown; reportProblem?: string }

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);
const text = (v: unknown, max = 200) => inert(typeof v === 'string' ? v : JSON.stringify(v) ?? 'none', max);

/** Why one PGLite or Postgres engine is not fully clean; empty means it is. */
function engineProblems(kind: string, e: Obj | null): string[] {
  if (!e) return [`${kind} is missing from the report`];
  const out: string[] = [];
  if (e.ran !== true) out.push(`${kind} did not run: ${text(e.not_run_reason ?? e.error ?? 'no reason')}`);
  if (e.error) out.push(`${kind} stopped: ${text(e.error)}`);
  if (obj(e.init)?.status !== 'pass') out.push(`${kind} init did not pass: ${text(obj(e.init)?.status ?? 'not run')}`);
  const smoke = obj(e.import_smoke);
  for (const step of ['import', 'get', 'search', 'list']) {
    const st = obj(smoke?.[step]);
    if (st?.status !== 'pass') out.push(`${kind} import smoke ${step}: ${text(st?.status ?? 'not run')}`);
  }
  const verbs = obj(e.verbs);
  for (const surface of ['cli', 'mcp']) {
    const v = obj(verbs?.[surface]);
    if (!v) { out.push(`${kind} ${surface} verb suite did not run`); continue; }
    if (v.error) out.push(`${kind} ${surface} verb suite error: ${text(v.error)}`);
    const cases = Array.isArray(v.cases) ? v.cases.map(obj) : [];
    if (cases.length === 0) out.push(`${kind} ${surface} verb suite reported no check`);
    const bad = cases.filter(c => !CLEAN_VERB.has(statusOf(c) ?? ''));
    if (bad.length) out.push(`${kind} ${surface} verb suite: ${bad.length} check(s) not passing (${bad.slice(0, 3).map(c => `${text(c?.case, 80)}: ${text(c?.status, 30)}`).join('; ')})`);
  }
  const l = obj(e.lme);
  if (!l) return [...out, `${kind} retrieval did not run`];
  const n = (k: string) => (typeof l[k] === 'number' && Number.isFinite(l[k]) ? (l[k] as number) : null);
  if (!(n('questions')! > 0) || n('answered') !== n('questions')) out.push(`${kind} retrieval answered ${n('answered') ?? 'no'} of ${n('questions') ?? 'no'} questions`);
  if (n('errors') !== 0) out.push(`${kind} retrieval had ${n('errors') ?? 'an unknown number of'} errored question(s): ${text(l.first_error ?? '')}`);
  if (l.stopped_early) out.push(`${kind} retrieval stopped early: ${text(l.stopped_early)}`);
  if (Array.isArray(l.cleanup_errors) ? l.cleanup_errors.length : l.cleanup_errors) out.push(`${kind} retrieval cleanup failed: ${text(l.cleanup_errors)}`);
  const degraded = obj(l.degraded);
  if (!degraded) out.push(`${kind} retrieval has no degraded count`);
  else for (const [arm, count] of Object.entries(degraded)) out.push(`${kind} ${arm} arm degraded on ${text(count, 20)} question(s)`);
  const arms = obj(l.arms);
  const missing = ARMS.filter(arm => !obj(arms?.[arm]));
  if (missing.length) out.push(`${kind} retrieval has no ${missing.join(', ')} score`);
  if (!(n('scoreable')! > 0) || n('all_arms') !== n('scoreable')) out.push(`${kind} retrieval scored every arm on ${n('all_arms') ?? 'no'} of ${n('scoreable') ?? 'no'} scoreable questions`);
  return out;
}

/** The method and capability a refusal text names, as `method/capability`; null when it names none. */
const refusedMember = (v: unknown): string | null => {
  const m = typeof v === 'string' ? /does not support ([\w.]+) yet \(it needs the (\w+) capability\)/.exec(v) : null;
  return m ? `${m[1]}/${m[2]}` : null;
};
/** The one retrieval error a refused import leaves: the import's own refusal, on the question it stopped after. */
const IMPORT_STOP = /^stopped after question 1: the engine refused the import$/;
/** What a smoke step prints when the engine refuses it on a capability, and what `get` prints for the page the refused import never wrote. */
const SMOKE_REFUSAL = /^engine_capability_missing: This brain's engine does not support [\w.]+(?: \([^()\n]*\))? yet \(it needs the \w+ capability\), so nothing ran\.$/;
const PAGE_ABSENT = /^Error \[page_not_found\]: Page not found: [^|\n]+ \| Fix: [^|\n]+ \| Docs: \S+$/;
const emptyObj = (v: unknown) => !!obj(v) && Object.keys(obj(v)!).length === 0;
/** What else went wrong in the Rust run whose import was refused on `signature`: its smoke steps after the import may
 * only refuse, and its retrieval must be that one refused import and nothing more (it stopped after question 1 on it,
 * no arm scored or degraded; the same rule as scripts/engine-pregate.ts besidesKnownGap, applied to any refusal). */
function besidesRefusal(rustEngine: Obj | null | undefined, signature: string): string[] {
  const out: string[] = [];
  const smoke = obj(rustEngine?.import_smoke);
  for (const step of ['get', 'search', 'list']) {
    const st = obj(smoke?.[step]);
    // The producer reports every non-zero exit as `refuse`, so the status alone does not tell a crash from a refusal.
    const expected = st?.status === 'refuse' && typeof st.detail === 'string' && (SMOKE_REFUSAL.test(st.detail) || (step === 'get' && PAGE_ABSENT.test(st.detail)));
    if (!expected) out.push(`Rust import smoke ${step} did not fail as a missing capability or an absent page: ${text(st ? `${String(st.status)} ${String(st.detail ?? '')}` : 'not run', 120)}`);
  }
  const l = obj(rustEngine?.lme);
  if (!l) return [...out, 'Rust retrieval did not run beside the refused import'];
  const first = typeof l.first_error === 'string' ? /^gbrain import: engine_capability_missing: (.*)$/s.exec(l.first_error)?.[1] : undefined;
  if (refusedMember(first) !== signature || first!.includes('\n')) out.push(`Rust retrieval failed for another reason than the refused import: ${text(l.first_error ?? 'no error recorded')}`);
  if (l.errors !== 1) out.push(`Rust retrieval had ${text(l.errors ?? 'an unknown number of', 20)} errored question(s), not only the refused import`);
  if (!(typeof l.stopped_early === 'string' && IMPORT_STOP.test(l.stopped_early))) out.push(`Rust retrieval did not stop on the refused import: ${text(l.stopped_early ?? 'it did not stop early')}`);
  if (Array.isArray(l.cleanup_errors) ? l.cleanup_errors.length : l.cleanup_errors) out.push(`Rust retrieval cleanup failed: ${text(l.cleanup_errors)}`);
  if (!emptyObj(l.degraded) || !emptyObj(l.arms)) out.push('Rust retrieval scored or degraded a search arm beside the refused import');
  return out;
}

/** Why this run is not "only the known gap"; empty means the report proves it failed only on the known Rust refusal. */
export function knownOnlyProblems(f: RunFacts): string[] {
  const out: string[] = [];
  if (f.result !== 'failure') out.push(`the pre-gate job ended ${f.result || 'with no result'}`);
  if (f.build !== 'success') out.push(`the Rust addon build ended ${f.build || 'without running'}`);
  // The final check runs only when every step before it passed; "failure" there with the known text is the only known path.
  if (f.rustcheck !== 'failure') out.push(`the final Rust check step ended ${f.rustcheck || 'without running'}`);
  const r = obj(f.report);
  if (!r) return [...out, f.reportProblem ?? 'report.json is not a JSON object'];
  if (obj(r.addon)?.present !== true) out.push('the report says the Rust addon is missing');
  const rust = obj(r.rust);
  if (rust?.status !== 'fail' || rust?.expected !== KNOWN_GAP) out.push(`Rust: ${text(rust?.status ?? 'no status', 20)}: ${text(rust?.detail ?? 'no detail', 400)}`);
  const engines = Array.isArray(r.engines) ? r.engines.map(obj) : [];
  if (!Array.isArray(r.engines)) out.push('the report has no engine list');
  const rustEngine = engines.find(e => e?.engine === 'rust');
  if (!rustEngine || rustEngine.ran !== true || rustEngine.error) out.push(`the Rust engine ${rustEngine ? `stopped: ${text(rustEngine.error ?? rustEngine.not_run_reason ?? 'did not run')}` : 'is missing from the report'}`);
  // A Rust verb check may refuse (the engine lacks that capability yet) or skip, but a wrong answer is a new failure:
  // the producer's expected marker reads only the suites' errors, not their checks.
  for (const surface of ['cli', 'mcp']) {
    const v = obj(obj(rustEngine?.verbs)?.[surface]);
    if (!v) { out.push(`rust ${surface} verb suite did not run`); continue; }
    if (v.error) out.push(`rust ${surface} verb suite error: ${text(v.error)}`);
    const cases = Array.isArray(v.cases) ? v.cases.map(obj) : [];
    // An empty or malformed suite is no evidence that anything ran, and a check that stopped passing can hide among
    // the refusals: each suite must pass at least as many checks as it passes today.
    const passed = cases.filter(c => statusOf(c) === 'pass').length;
    const seedNamed = seedCapabilities(v.seed_error);
    if (v.seeded !== true && !isSeedGap(seedNamed)) out.push(`rust ${surface} entity seed failed for a reason outside the known gap (${GAP_CAPABILITIES.join(', ')}); capability named: ${text(seedNamed.join(', ') || 'none', 80)}: ${text(v.seed_error ?? 'no seed error recorded', 200)}`);
    else if (v.seeded === true && cases.some(c => statusOf(c) === 'skip' && c?.detail === ENTITY_SEED_SKIP)) out.push(`rust ${surface} verb suite skipped its entity checks although its seed did not fail`);
    if (passed < RUST_MIN_PASS[surface]!) out.push(`rust ${surface} verb suite passed ${passed} check(s), fewer than the ${RUST_MIN_PASS[surface]} it passes today${Array.isArray(v.cases) ? '' : ' (no check list)'}`);
    for (const why of ['gave a wrong answer', REFUSED_OUTSIDE]) {
      const bad = cases.filter(c => rustCaseProblem(c) === why);
      if (bad.length) out.push(`rust ${surface} verb suite: ${bad.length} check(s) ${why} (${bad.slice(0, 3).map(c => `${text(c?.case, 80)}: ${text(c?.status, 30)} ${text(c?.detail, 120)}`).join('; ')})`);
    }
  }
  for (const kind of ['pglite', 'postgres']) out.push(...engineProblems(kind, engines.find(e => e?.engine === kind) ?? null));
  // The producer's summary names only the import refusal, so a refusal alone must also leave the rest of the Rust run as the refusal does.
  const refused = importRefusal(out);
  if (refused) out.push(...besidesRefusal(rustEngine, refused));
  return out;
}

export interface Filed { action: 'create' | 'update' | 'comment'; title: string; issue?: number; reasons: string[] }

/** The whole `Rust:` reason for an import refused on a missing capability, as knownOnlyProblems writes it. */
const IMPORT_REFUSAL = /^Rust: fail: the brain did not work: import refuse: engine_capability_missing: This brain's engine does not support ([\w.]+) yet \(it needs the (\w+) capability\), so nothing ran\.$/;
/**
 * `method/capability` when the run's only problem is the Rust import refused on a missing capability; null otherwise.
 * PGLite, Postgres and the Rust verb suites were then as clean as for the known gap, so a repeat of the same refusal
 * is the same open failure, not a new one.
 */
export function importRefusal(reasons: readonly string[]): string | null {
  const m = reasons.length === 1 ? IMPORT_REFUSAL.exec(reasons[0]!) : null;
  return m ? `${m[1]}/${m[2]}` : null;
}
const RED_TITLE = `Nightly red: ${WORKFLOW} (run `;
/** The lowest-numbered OPEN pre-gate issue this router filed for the same import refusal alone. */
async function openTracker(client: GitHubClient, signature: string): Promise<Issue | undefined> {
  // Every open page: this router opens an issue for most other failures each night, so an older tracker can sit far down.
  const open = await listLabeled(client, 'engine-pregate', 'open', 50);
  return open
    .filter(i => i.state === 'open' && !i.pull_request && i.title.startsWith(RED_TITLE))
    .filter(i => {
      const listed = (i.body ?? '').split('\n').filter(l => l.startsWith('- ')).map(l => l.slice(2));
      return importRefusal(listed) === signature;
    })
    .sort((a, b) => a.number - b.number)[0];
}

function body(runUrl: string, f: RunFacts, reasons: string[]): string {
  const rust = obj(obj(f.report)?.rust);
  const lines = [`Scheduled run: ${runUrl}`, '', `Rust: ${text(rust?.status ?? 'unknown', 20)}. ${text(rust?.detail ?? '', 600)}`, ''];
  if (reasons.length) lines.push('The report does not show a run that failed only on the known Rust gap:', '', ...reasons.slice(0, 40).map(x => `- ${inert(x, 400)}`), '');
  else {
    lines.push('This run failed only on the known Rust gap: `.rust.expected` matches exactly, and PGLite and Postgres were fully clean (no verb-suite error, every search arm scored on every question, none degraded). This issue stays open until the Rust engine supports persistence_journal.', '');
    // Record which capability refused each Rust entity seed, so a change in the refusal stays visible here.
    const engines = obj(f.report)?.engines;
    const verbs = obj((Array.isArray(engines) ? engines.map(obj) : []).find(e => e?.engine === 'rust')?.verbs);
    for (const surface of ['cli', 'mcp']) {
      const v = obj(verbs?.[surface]);
      const named = seedCapabilities(v?.seed_error);
      if (v?.seeded !== true && isSeedGap(named)) lines.push(`- Rust ${surface} entity seed refused: it needs the ${named.join(', ')} capability.`);
    }
    if (lines.at(-1) !== '') lines.push('');
  }
  lines.push('The report is in the run\'s `engine-pregate` artifact. Re-check: `gh workflow run engine-pregate-nightly.yml --ref master`.');
  if (reasons.length) lines.push('', importRefusal(reasons)
    ? 'A later run that fails with this same Rust import refusal alone comments here while this issue is open; any other failure opens a new issue.'
    : 'The nightly pre-gate opens a new issue for every run that is not the known gap alone.');
  return lines.join('\n');
}

/** How long finding the open tracker, and then commenting on it, may each take before the run opens its own issue. */
const LOOKUP_MS = 120_000;
/** `work`'s value, or `fallback` when it rejects or outlasts `ms`. The issue job has a fixed timeout, so a GitHub call
 * that never answers must not keep the run from filing its issue. */
async function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>(resolve => { timer = setTimeout(resolve, ms, fallback); });
  try { return await Promise.race([work.catch(() => fallback), late]); } finally { clearTimeout(timer); }
}
/**
 * The open tracker for this refusal, read again just before the write, or undefined. The listing can be stale, so a
 * tracker that closed or vanished is not used, and a listing that fails or outlasts `ms` must not lose the run's issue:
 * the caller then opens a new one, as before.
 */
async function liveTracker(client: GitHubClient, signature: string, ms: number): Promise<Issue | undefined> {
  return within((async () => {
    const found = await openTracker(client, signature);
    return found && (await client.request<Issue>('GET', `repos/{repo}/issues/${found.number}`)).state === 'open' ? found : undefined;
  })(), ms, undefined);
}

/** Files this run's issue: the standing known-red issue for the known gap alone, a comment on the open issue for a
 * repeated Rust import refusal alone, a new issue for anything else. */
export async function fileIssue(client: GitHubClient, f: RunFacts, runId: number, repo: string, dryRun = false, lookupMs = LOOKUP_MS): Promise<Filed> {
  const reasons = knownOnlyProblems(f);
  const runUrl = `https://github.com/${repo}/actions/runs/${runId}`;
  if (reasons.length) {
    const title = `${RED_TITLE}${runId})`;
    const signature = importRefusal(reasons);
    const tracker = signature ? await liveTracker(client, signature, lookupMs) : undefined;
    if (tracker) {
      const said = `Scheduled run ${runUrl} failed the same way: the Rust import refused on ${inert(signature, 120)} and nothing else failed.`;
      const commented = dryRun || await within(commentIssue(client, tracker.number, said).then(() => true), lookupMs, false);
      if (commented) return { action: 'comment', title: tracker.title, issue: tracker.number, reasons };
    }
    if (dryRun) return { action: 'create', title, reasons };
    for (const name of LABELS) await ensureLabel(client, name, 'b60205', 'A scheduled workflow is red');
    const made = await createIssue(client, title, body(runUrl, f, reasons), LABELS);
    return { action: 'create', title, issue: made.number, reasons };
  }
  const labels = [...LABELS, 'known-red'];
  const open: Issue[] = [];
  for (let page = 1; page <= 50; page++) {
    const batch = await client.request<Issue[]>('GET', `repos/{repo}/issues?labels=known-red&state=open&per_page=100&page=${page}`);
    open.push(...batch.filter(i => i.state === 'open' && !i.pull_request && i.title === KNOWN_TITLE));
    if (batch.length < 100) break;
  }
  const standing = open.sort((a, b) => a.number - b.number)[0];
  if (dryRun) return { action: standing ? 'update' : 'create', title: KNOWN_TITLE, issue: standing?.number, reasons };
  if (standing) {
    await updateIssue(client, standing.number, { body: body(runUrl, f, reasons) });
    return { action: 'update', title: KNOWN_TITLE, issue: standing.number, reasons };
  }
  for (const name of labels) await ensureLabel(client, name, 'fbca04', 'A scheduled workflow is red');
  const made = await createIssue(client, KNOWN_TITLE, body(runUrl, f, reasons), labels);
  return { action: 'create', title: KNOWN_TITLE, issue: made.number, reasons };
}

/** Reads report.json; a missing or unparseable file becomes `reportProblem`, which always opens a new issue. */
export function readReport(path: string): Pick<RunFacts, 'report' | 'reportProblem'> {
  if (!path || !existsSync(path)) return { report: null, reportProblem: 'no report.json was found (the run wrote none, or the artifact did not download)' };
  try { return { report: JSON.parse(readFileSync(path, 'utf8')) }; } catch (e) {
    return { report: null, reportProblem: `report.json is not readable JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
}

if (import.meta.main) {
  const flag = (name: string) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] ?? '' : ''; };
  const runId = Number(flag('--run-id'));
  const repo = flag('--repo');
  if (!Number.isInteger(runId) || runId <= 0 || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    console.error('usage: bun scripts/engine-pregate-issue.ts --report <f> --result <r> --build <o> --rustcheck <c> --run-id <id> --repo <owner/name> [--dry-run]');
    process.exit(2);
  }
  const facts: RunFacts = { result: flag('--result'), build: flag('--build'), rustcheck: flag('--rustcheck'), ...readReport(flag('--report')) };
  const filed = await fileIssue(restClient(repo), facts, runId, repo, process.argv.includes('--dry-run'));
  console.log(`[engine-pregate-issue] ${filed.action} ${filed.issue ? `#${filed.issue} ` : ''}${filed.title}${filed.reasons.length ? `: ${filed.reasons.join('; ')}` : ' (known gap only)'}`);
  // A request abandoned at its deadline can still hold the event loop open; the issue is filed, so end the step now.
  process.exit(0);
}
