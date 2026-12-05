#!/usr/bin/env bun
/**
 * Files the GitHub issue for a red scheduled Engine pre-gate nightly run (the workflow's `issue` job). Pre-gate only:
 * nightly-watch does not watch this workflow, so the shared nightly-red script never sees it.
 *
 *   bun scripts/engine-pregate-issue.ts --report <report.json> --result <pregate job result> --build <rustbuild outcome>
 *     --rustcheck <final check step conclusion> --run-id <id> --repo <owner/name> [--dry-run]
 *
 * Two paths, nothing else:
 * - The run failed ONLY on the known Rust persistence_journal import refusal (an exact match of the report's
 *   `rust.expected`, with every other part of the run clean): update the one standing `Nightly known-red` issue,
 *   or open it when none is open.
 * - Any other failure: open a NEW issue, every time. No adoption of an older issue, no dedupe, no auto-close: people
 *   close these issues, and close duplicates by hand.
 * When in doubt (no report, an unreadable report, a step that did not run), the run is "any other failure".
 */
import { existsSync, readFileSync } from 'node:fs';
import { createIssue, ensureLabel, inert, restClient, updateIssue, type GitHubClient, type Issue } from './lib/gh-issue.ts';

/** The exact `rust.expected` text scripts/engine-pregate.ts writes for the known gap (pinned equal by the test). */
export const KNOWN_GAP = 'Rust: import refused on master (engine_capability_missing persistence_journal) — expected until the Rust engine parts land';
export const WORKFLOW = 'Engine pre-gate nightly';
export const KNOWN_TITLE = `Nightly known-red: ${WORKFLOW}`;
export const LABELS = ['nightly-red', 'engine-pregate'];

export interface RunFacts { result: string; build: string; rustcheck: string; report: unknown }
type EngineLike = { engine?: string; ran?: boolean; not_run_reason?: string; error?: string; lme?: { errors?: number; first_error?: string; stopped_early?: string; cleanup_errors?: string[] } };
type ReportLike = { addon?: { present?: boolean }; rust?: { status?: string; detail?: string; expected?: string }; engines?: EngineLike[] };

/** Why this run is not "only the known gap"; empty means it failed only on the known Rust refusal. */
export function otherFailures(f: RunFacts): string[] {
  const out: string[] = [];
  if (f.result !== 'failure') out.push(`the pre-gate job ended ${f.result || 'with no result'}`);
  if (f.build !== 'success') out.push(`the Rust addon build ended ${f.build || 'without running'}`);
  // The final check runs only when every step before it passed; "failure" there with the known text is the only known path.
  if (f.rustcheck !== 'failure') out.push(`the final Rust check step ended ${f.rustcheck || 'without running'}`);
  const r = (f.report && typeof f.report === 'object' ? f.report : null) as ReportLike | null;
  if (!r) return [...out, 'no readable report.json'];
  if (r.addon?.present !== true) out.push('the report says the Rust addon is missing');
  if (r.rust?.status !== 'fail' || r.rust?.expected !== KNOWN_GAP) out.push(`Rust: ${r.rust?.status ?? 'no status'}: ${r.rust?.detail ?? 'no detail'}`);
  const engines = Array.isArray(r.engines) ? r.engines : [];
  for (const kind of ['pglite', 'postgres']) {
    const e = engines.find(x => x?.engine === kind);
    if (!e) { out.push(`${kind} is missing from the report`); continue; }
    if (!e.ran) out.push(`${kind} did not run: ${e.not_run_reason ?? e.error ?? 'no reason'}`);
    if (e.error) out.push(`${kind} stopped: ${e.error}`);
    const l = e.lme;
    if (!l) out.push(`${kind} retrieval did not run`);
    else {
      if ((l.errors ?? 0) > 0) out.push(`${kind} retrieval had ${l.errors} errored question(s): ${l.first_error ?? ''}`);
      if (l.stopped_early) out.push(`${kind} retrieval stopped early: ${l.stopped_early}`);
      if (l.cleanup_errors?.length) out.push(`${kind} retrieval cleanup failed: ${l.cleanup_errors.join('; ')}`);
    }
  }
  return out;
}

export interface Filed { action: 'create' | 'update'; title: string; issue?: number; reasons: string[] }

function body(runUrl: string, f: RunFacts, reasons: string[]): string {
  const r = (f.report ?? {}) as ReportLike;
  const lines = [
    `Scheduled run: ${runUrl}`,
    '',
    `Rust: ${inert(r.rust?.status ?? 'unknown', 20)}. ${inert(r.rust?.detail ?? '', 600)}`,
    '',
  ];
  if (reasons.length) lines.push('This run failed on more than the known Rust gap:', '', ...reasons.map(x => `- ${inert(x, 400)}`), '');
  else lines.push('This run failed only on the known Rust gap (`.rust.expected` matches exactly). This issue stays open until the Rust engine supports persistence_journal.', '');
  lines.push('The report is in the run\'s `engine-pregate` artifact. Re-check: `gh workflow run engine-pregate-nightly.yml --ref master`.');
  if (reasons.length) lines.push('', 'The nightly pre-gate opens a new issue for every non-known failure; duplicates are closed by hand.');
  return lines.join('\n');
}

/** Files this run's issue: the standing known-red issue for the known gap only, a new issue for anything else. */
export async function fileIssue(client: GitHubClient, f: RunFacts, runId: number, repo: string, dryRun = false): Promise<Filed> {
  const reasons = otherFailures(f);
  const runUrl = `https://github.com/${repo}/actions/runs/${runId}`;
  if (reasons.length) {
    const title = `Nightly red: ${WORKFLOW} (run ${runId})`;
    if (dryRun) return { action: 'create', title, reasons };
    for (const name of LABELS) await ensureLabel(client, name, 'b60205', 'A scheduled workflow is red');
    const made = await createIssue(client, title, body(runUrl, f, reasons), LABELS);
    return { action: 'create', title, issue: made.number, reasons };
  }
  const labels = [...LABELS, 'known-red'];
  const open: Issue[] = [];
  for (let page = 1; page <= 50; page++) {
    const batch = await client.request<Issue[]>('GET', `repos/{repo}/issues?labels=known-red&state=open&per_page=100&page=${page}`);
    open.push(...batch.filter(i => !i.pull_request && i.title === KNOWN_TITLE));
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

if (import.meta.main) {
  const flag = (name: string) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] ?? '' : ''; };
  const runId = Number(flag('--run-id'));
  const repo = flag('--repo');
  if (!Number.isInteger(runId) || runId <= 0 || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    console.error('usage: bun scripts/engine-pregate-issue.ts --report <f> --result <r> --build <o> --rustcheck <c> --run-id <id> --repo <owner/name> [--dry-run]');
    process.exit(2);
  }
  const path = flag('--report');
  let report: unknown = null;
  try { report = path && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null; } catch (e) { console.error(`report.json is not readable JSON: ${e instanceof Error ? e.message : String(e)}`); }
  const facts: RunFacts = { result: flag('--result'), build: flag('--build'), rustcheck: flag('--rustcheck'), report };
  const filed = await fileIssue(restClient(repo), facts, runId, repo, process.argv.includes('--dry-run'));
  console.log(`[engine-pregate-issue] ${filed.action} ${filed.issue ? `#${filed.issue} ` : ''}${filed.title}${filed.reasons.length ? `: ${filed.reasons.join('; ')}` : ' (known gap only)'}`);
}
