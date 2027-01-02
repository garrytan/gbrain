#!/usr/bin/env bun
/**
 * The report of the PR stress gate, the READY check and the race hunt: it alone decides, from the plan and the shards' manifests.
 *
 *   bun scripts/stress/report.ts --mode gate|ready|race-hunt --plan <plan.json> --manifests <dir> [--json <out>]
 *
 * Env: PLAN_RESULT, SHARDS_RESULT, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GH_TOKEN, GATE_SINCE (exemptions must predate it).
 * The job that runs it checks out a few files and installs nothing, so import only files its sparse checkout names
 * (test/scripts/stress-gate.test.ts). Docs: docs/TESTING.md#stress-gate.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { inert, restClient, type GitHubClient } from '../lib/gh-issue.ts';
import type { Mode, Plan } from './gate.ts';
import { ON_MASTER, failsOnMaster, loadMasterRuns, type MasterRuns } from './ready.ts';
import { DEFAULT_ITERATIONS, RACE_HUNT_DOCS, READY_DOCS, STRESS_DOCS, redact, reproduceLine } from './text.ts';

export const RACE_SHARD_BUDGET_MS = 36 * 60_000;
export const RACE_MIN_ITERATIONS = 3;
/** Only the 3-iteration floor may exceed RACE_MAX_SHARDS: 96 × 36 minutes (3,456 shard-minutes, 8 waves) holds the whole listed floor — 1,538 arms, 74 shards without cached weights on 2026-12-27. */
export const RACE_FLOOR_MAX_SHARDS = 96;
export const EXEMPTION_LABELS = ['master-red', 'flake', 'nightly-red'];
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const BOT = 'github-actions[bot]';

// ── Exemptions ────────────────────────────────────────────────────────────────

export interface Exemption { file: string; test: string; backend: string; signature: string; owner: string; expires: string; issue: number; url: string }
export interface GhIssue { number: number; html_url?: string; title?: string; body?: string | null; created_at: string; user?: { login: string }; author_association?: string; labels?: Array<{ name: string } | string>; pull_request?: unknown }
interface GhComment { body?: string; user?: { login: string }; author_association?: string }
interface GhEvent { event: string; label?: { name: string }; actor?: { login: string } }

const MARKER = '<!-- gbrain-stress-exemption -->';

/** Every exemption block (`<!-- gbrain-stress-exemption -->` then a ```json object or array) in a text. */
export function parseExemptionBlocks(text: string): Array<Omit<Exemption, 'issue' | 'url'>> {
  const out: Array<Omit<Exemption, 'issue' | 'url'>> = [];
  let at = text.indexOf(MARKER);
  while (at !== -1) {
    const rest = text.slice(at + MARKER.length).trimStart();
    const m = /^```json\n([\s\S]*?)\n```/.exec(rest);
    if (m) {
      try {
        const parsed = JSON.parse(m[1]!) as unknown;
        for (const row of Array.isArray(parsed) ? parsed : [parsed]) {
          const r = row as Record<string, unknown>;
          if (['file', 'test', 'backend', 'signature', 'owner', 'expires'].every(k => typeof r[k] === 'string' && (r[k] as string).length > 0) && /^\d{4}-\d{2}-\d{2}$/.test(r.expires as string)) {
            out.push({ file: r.file as string, test: r.test as string, backend: r.backend as string, signature: r.signature as string, owner: r.owner as string, expires: r.expires as string });
          }
        }
      } catch { /* malformed block grants nothing */ }
    }
    at = text.indexOf(MARKER, at + MARKER.length);
  }
  return out;
}

/**
 * Exemptions from open master-red, flake or nightly-red issues. An issue
 * counts only when the nightly-watch bot or a maintainer opened it or applied
 * one of those labels, and it predates `since`; a block counts from the issue
 * body or a comment by the bot or a maintainer. Any API failure returns
 * `incomplete` and grants nothing.
 */
export async function loadExemptions(client: GitHubClient, since: string): Promise<{ exemptions: Exemption[]; openIssues: GhIssue[]; incomplete?: string }> {
  try {
    const seen = new Map<number, GhIssue>();
    for (const label of EXEMPTION_LABELS) {
      for (let page = 1; page <= 5; page++) {
        const batch = await client.request<GhIssue[]>('GET', `repos/{repo}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100&page=${page}`);
        for (const i of batch) if (!i.pull_request) seen.set(i.number, i);
        if (batch.length < 100) break;
      }
    }
    const permission = new Map<string, boolean>();
    const maintainer = async (login: string | undefined): Promise<boolean> => {
      if (!login) return false;
      if (login === BOT) return true;
      if (!permission.has(login)) {
        try {
          const r = await client.request<{ permission?: string }>('GET', `repos/{repo}/collaborators/${encodeURIComponent(login)}/permission`);
          permission.set(login, ['admin', 'maintain', 'write'].includes(r.permission ?? ''));
        } catch { permission.set(login, false); }
      }
      return permission.get(login)!;
    };
    const exemptions = (await Promise.all([...seen.values()].map(async (issue): Promise<Exemption[]> => {
      if (!(Date.parse(issue.created_at) < Date.parse(since))) return [];
      let trusted = issue.user?.login === BOT || TRUSTED_ASSOCIATIONS.has(issue.author_association ?? '');
      if (!trusted) {
        const events = await client.request<GhEvent[]>('GET', `repos/{repo}/issues/${issue.number}/events?per_page=100`);
        for (const e of events) if (e.event === 'labeled' && EXEMPTION_LABELS.includes(e.label?.name ?? '') && await maintainer(e.actor?.login)) { trusted = true; break; }
      }
      if (!trusted) return [];
      const texts = [issue.body ?? ''];
      const comments = await client.request<GhComment[]>('GET', `repos/{repo}/issues/${issue.number}/comments?per_page=100`);
      for (const c of comments) if (c.user?.login === BOT || TRUSTED_ASSOCIATIONS.has(c.author_association ?? '')) texts.push(c.body ?? '');
      return texts.flatMap(parseExemptionBlocks).map(block => ({ ...block, issue: issue.number, url: issue.html_url ?? `#${issue.number}` }));
    }))).flat();
    return { exemptions, openIssues: [...seen.values()] };
  } catch (e) {
    return { exemptions: [], openIssues: [], incomplete: (e as Error).message };
  }
}

export interface StressFailure { file: string; iteration: number; seed: number; test: string; backend: string; signature: string; message: string; reproduce: string; context: string }

/** A failure is exempt only when file, test name, backend and signature all match an unexpired record. */
export function matchExemption(f: StressFailure, exemptions: Exemption[], today: string): Exemption | undefined {
  return exemptions.find(e => e.file === f.file && e.test === f.test && e.backend === f.backend && e.signature === f.signature && e.expires >= today);
}

// ── Report ────────────────────────────────────────────────────────────────────

interface Manifest { sha: string; bun: string; run_id: string; artifact: string; files: Array<{ file: string; status: string; firstIteration: number; iterations: Array<{ index: number }>; reason?: string; replaced?: boolean }>; failures: StressFailure[]; setup_ms: number; run_ms: number }

export function loadManifests(dir: string): Manifest[] {
  const out: Manifest[] = [];
  if (!existsSync(dir)) return out;
  const walk = (d: string) => { for (const e of readdirSync(d)) { const p = join(d, e); if (statSync(p).isDirectory()) { if (e !== ON_MASTER) walk(p); } else if (e === 'stress-manifest.json') out.push(JSON.parse(readFileSync(p, 'utf8'))); } };
  walk(dir);
  return out;
}

/** Planned (file, iteration) pairs no manifest accounts for: an incomplete shard never reads as a pass. */
export function missingWork(plan: Plan, manifests: Manifest[]): string[] {
  const done = new Set<string>();
  for (const m of manifests) for (const f of m.files) {
    if (f.status === 'not-stressed') { for (const s of plan.shards) for (const i of s.items) if (i.file === f.file && (!f.replaced || i.first === f.firstIteration)) for (let k = i.first; k < i.first + i.count; k++) done.add(`${f.file}#${k}`); continue; }
    for (const it of f.iterations) done.add(`${f.file}#${it.index}`);
  }
  const missing: string[] = [];
  for (const s of plan.shards) for (const i of s.items) {
    const absent = Array.from({ length: i.count }, (_, k) => i.first + k).filter(k => !done.has(`${i.file}#${k}`));
    if (absent.length) missing.push(`${i.file} iterations ${absent[0]}-${absent[absent.length - 1]} (shard ${s.index})`);
  }
  return missing;
}

export interface JobTiming { name: string; conclusion?: string | null; created_at: string; started_at: string | null; completed_at: string | null }
const p95 = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]! : 0; };

/** p95 queue (created → started) and completion (created → completed) minutes of the shard jobs, and their runner-minutes. */
export function shardTimings(jobs: JobTiming[]): { shards: number; p95QueueMin: number; p95CompletionMin: number; runnerMin: number } {
  const shards = jobs.filter(j => /Stress shard|READY shard|Race hunt shard/.test(j.name) && j.conclusion !== 'skipped' && j.started_at && j.completed_at);
  const min = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 60_000;
  return {
    shards: shards.length,
    p95QueueMin: p95(shards.map(j => min(j.created_at, j.started_at!))),
    p95CompletionMin: p95(shards.map(j => min(j.created_at, j.completed_at!))),
    runnerMin: shards.reduce((s, j) => s + min(j.started_at!, j.completed_at!), 0),
  };
}

export interface ReportInput {
  plan: Plan | undefined; planResult: string; shardsResult: string; manifests: Manifest[];
  exemptions: Awaited<ReturnType<typeof loadExemptions>>; timings?: ReturnType<typeof shardTimings>; today: string; artifact: string;
  /** READY check: what each failed file did on plain master. */
  masterRuns?: MasterRuns;
}

/** Summary markdown, `::error` lines and the exit code. Reproduce commands come from validated fields and are never passed through inert(). */
export function buildReport(r: ReportInput): { summary: string; errors: string[]; exit: number } {
  const mode = r.plan?.mode ?? 'gate';
  const docs = { gate: STRESS_DOCS, ready: READY_DOCS, 'race-hunt': RACE_HUNT_DOCS }[mode];
  const title = { gate: 'PR stress gate (`stress-changed-tests`)', ready: 'READY check', 'race-hunt': 'Race hunt (`race-hunt`)' }[mode];
  const label = { gate: 'stress gate', ready: 'READY check', 'race-hunt': 'race hunt' }[mode];
  const lines: string[] = [`## ${title}${r.plan?.diagnostic ? ' — diagnostic dispatch (never opens, updates or closes an issue)' : ''}`, ''];
  const errors: string[] = [];
  if (r.planResult !== 'success' || !r.plan) {
    const why = 'the plan job failed, so the set of files to stress is unknown';
    lines.push(`**Failed:** ${why}. Next: read the "Stress plan" job log; if it says the merge base is missing, fetch it (\`git fetch --no-tags origin master\`) and re-run. Docs: ${docs}`);
    errors.push(`stress plan did not succeed (${r.planResult}). Why: ${why}. Next: read the plan job log and re-run. Docs: ${docs}`);
    return { summary: lines.join('\n'), errors, exit: 1 };
  }
  const plan = r.plan;
  if (!plan.run && !plan.unrun.length) {
    lines.push(`**Passed:** ${plan.reason}.`);
    for (const n of plan.notStressed) lines.push(`- not stressed: \`${n.file}\`: ${n.reason}`);
    return { summary: lines.join('\n'), errors, exit: 0 };
  }
  const failures = r.manifests.flatMap(m => m.failures);
  const missing = missingWork(plan, r.manifests);
  const exempt: Array<{ f: StressFailure; e: Exemption }> = [];
  const real: StressFailure[] = [];
  const onMaster: StressFailure[] = [];
  const masterRuns = r.masterRuns ?? {};
  for (const f of failures) {
    const e = mode !== 'race-hunt' && !r.exemptions.incomplete ? matchExemption(f, r.exemptions.exemptions, r.today) : undefined;
    if (e) exempt.push({ f, e }); else if (failsOnMaster(masterRuns, f)) onMaster.push(f); else real.push(f);
  }
  const fileCount = plan.files.length;
  const iterationTotal = plan.files.reduce((s, f) => s + f.iterations, 0);
  lines.push(`${fileCount} file(s), ${iterationTotal} iteration(s) across ${plan.shards.length} shard(s); a fresh database per database iteration.`);
  if (mode === 'ready') lines.push(`Ran \`${plan.head}\` merged into master \`${plan.base}\`. For the reproduce lines, check out the first and merge the second.`);
  if (r.timings) lines.push(`Shards: ${r.timings.shards}, runner-minutes ${r.timings.runnerMin.toFixed(1)}, p95 queue ${r.timings.p95QueueMin.toFixed(1)} min, p95 completion ${r.timings.p95CompletionMin.toFixed(1)} min.`);
  lines.push('');
  const byFile = new Map<string, StressFailure[]>();
  for (const f of real) byFile.set(f.file, [...(byFile.get(f.file) ?? []), f]);
  if (byFile.size) {
    lines.push(`### Failed (${byFile.size} file${byFile.size > 1 ? 's' : ''})`, '');
    for (const [file, fs] of byFile) {
      const sorted = [...fs].sort((a, b) => a.iteration - b.iteration);
      const iterations = [...new Set(sorted.map(f => f.iteration))];
      const planned = plan.files.find(p => p.file === file)?.iterations ?? DEFAULT_ITERATIONS;
      const first = sorted[0]!;
      const reproduce = reproduceLine({ file, iterations: planned, firstIteration: first.iteration, seed: first.seed - first.iteration + 1, postgres: plan.files.find(p => p.file === file)?.profile === 'postgres-arm' || file.startsWith('test/e2e/') });
      const count = planned === 1 ? 'failed' : `failed ${iterations.length} of ${planned} iterations (first: iteration ${first.iteration})`;
      const headline = mode === 'race-hunt'
        ? `${count}; open a repair PR that root-causes it`
        : planned === 1 ? `${count}. Find the cause before this change lands` : `${count}. A flaky touched file must be root-caused in this PR`;
      const why = planned === 1 ? 'the file does not pass with this change' : 'the same commit passed and failed across iterations';
      const run = masterRuns[file];
      lines.push(`- \`${file}\`: ${headline}.`, `  - test: ${inert(first.test)}; backend ${inert(first.backend)}; ${inert(redact(first.message.split('\n')[0] ?? ''), 300)}`, ...(run ? [`  - on master: ${'notRun' in run ? `not run, ${run.notRun}` : run.failed.length ? 'other tests of this file fail, this one passes' : 'the file passes'}`] : []), '', '  ```bash', `  ${reproduce}`, `  # ${inert(redact(first.context), 400)}`, '  ```', '');
      errors.push(`file=${file}::${label}: ${headline}. Why: ${why}. Reproduce: ${reproduce} (${r.artifact || 'see the run artifacts'}). Docs: ${docs}`);
    }
  }
  if (onMaster.length) {
    lines.push('### Also fails on master', '');
    for (const f of onMaster) lines.push(`- \`${f.file}\` ${inert(f.test)}: fails on plain master too; not counted.`);
    lines.push('');
  }
  if (exempt.length) {
    lines.push('### Known failures (exempt)', '');
    for (const { f, e } of exempt) lines.push(`- \`${f.file}\` ${inert(f.test)}: matches the open issue ${e.url} (owner ${inert(e.owner)}, expires ${e.expires}); not counted. Any other failure still fails the check.`);
    lines.push('');
  }
  if (mode !== 'race-hunt') {
    const touched = plan.files.map(p => p.file);
    const known = r.exemptions.openIssues.filter(i => touched.some(f => (i.body ?? '').includes(f) || (i.title ?? '').includes(f)));
    if (known.length) { lines.push('### Touched files with an open issue', ''); for (const i of known) lines.push(`- ${i.html_url ?? `#${i.number}`}: ${inert(i.title ?? '')}`); lines.push(''); }
    if (r.exemptions.incomplete) lines.push(`Exemption lookup incomplete (${inert(r.exemptions.incomplete, 200)}): no exemption was granted.`, '');
  }
  if (missing.length) {
    lines.push('### Incomplete', '', `Shards result: ${r.shardsResult}. These planned iterations left no receipt, so the run cannot pass:`, ...missing.map(m => `- ${m}`), '', `Next: open the failed shard's log; re-run the job when the cause is outside the PR. Docs: ${docs}`, '');
    errors.push(`${missing.length} planned work item(s) left no receipt (shards: ${r.shardsResult}). Why: an unrun iteration is not a pass. Next: read the shard logs and re-run. Docs: ${docs}`);
  }
  if (plan.unrun.length) {
    lines.push('### Race hunt over budget', '', `These files did not fit ${RACE_FLOOR_MAX_SHARDS} shards × ${RACE_SHARD_BUDGET_MS / 60_000} minutes at ${RACE_MIN_ITERATIONS} iterations and did not run:`, ...plan.unrun.map(f => `- \`${f}\``), '', `Next: speed up the slowest listed files or raise RACE_FLOOR_MAX_SHARDS. Docs: ${docs}`, '');
    errors.push(`race hunt over budget: ${plan.unrun.length} file(s) did not run (${plan.unrun.slice(0, 5).join(', ')}${plan.unrun.length > 5 ? ', …' : ''}). Why: files are never dropped silently. Next: speed up the slowest files or raise RACE_FLOOR_MAX_SHARDS. Docs: ${docs}`);
  }
  if (plan.notStressed.length) { lines.push('### Not stressed', ''); for (const n of plan.notStressed) lines.push(`- \`${n.file}\`: ${n.reason}`); lines.push(''); }
  const runtimeSkips = r.manifests.flatMap(m => m.files.filter(f => f.status === 'not-stressed'));
  for (const s of runtimeSkips) lines.push(`- not stressed at run time: \`${s.file}\`: ${inert(s.reason ?? '')}`);
  for (const h of plan.helpers) if (h.listedOnly.length) lines.push(`- helper \`${h.helper}\` has ${h.importers} direct importers; stressed ${h.stressed.length} (its own tests and a sample seeded by the head SHA). Not stressed here: ${h.listedOnly.map(f => `\`${f}\``).join(', ')}${h.listedOnly.some(f => f.startsWith('test/e2e/')) ? '; their Postgres arms join that night\'s race hunt' : ''}.`);
  const exit = byFile.size || missing.length || plan.unrun.length ? 1 : 0;
  if (!exit) lines.push('', `**Passed.** Every planned iteration ran and passed.`);
  return { summary: lines.join('\n'), errors, exit };
}

// ── CLI ───────────────────────────────────────────────────────────────────────

export function arg(argv: string[], name: string): string | undefined { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; }

export async function reportCommand(argv: string[], mode: Mode): Promise<number> {
  const planPath = arg(argv, '--plan');
  const plan = planPath && existsSync(planPath) ? JSON.parse(readFileSync(planPath, 'utf8')) as Plan : undefined;
  const manifestDir = arg(argv, '--manifests') ?? '';
  const manifests = loadManifests(manifestDir);
  const repo = process.env.GITHUB_REPOSITORY ?? '';
  const client = repo ? restClient(repo) : undefined;
  const since = process.env.GATE_SINCE || new Date().toISOString();
  const exemptions = mode !== 'race-hunt' && plan?.run && client ? await loadExemptions(client, since) : { exemptions: [], openIssues: [] };
  let timings: ReturnType<typeof shardTimings> | undefined;
  if (client && process.env.GITHUB_RUN_ID) {
    try {
      const jobs: JobTiming[] = [];
      for (let page = 1; ; page++) {
        const batch = await client.request<{ total_count: number; jobs: JobTiming[] }>('GET', `repos/{repo}/actions/runs/${process.env.GITHUB_RUN_ID}/attempts/${process.env.GITHUB_RUN_ATTEMPT ?? 1}/jobs?per_page=100&page=${page}`);
        jobs.push(...batch.jobs);
        if (batch.jobs.length < 100 || jobs.length >= batch.total_count) break;
      }
      timings = shardTimings(jobs);
    } catch { /* timings are informational */ }
  }
  const artifact = process.env.GITHUB_SERVER_URL && repo && process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}` : '';
  const report = buildReport({ plan, planResult: process.env.PLAN_RESULT ?? 'success', shardsResult: process.env.SHARDS_RESULT ?? 'success', manifests, exemptions, timings, today: new Date().toISOString().slice(0, 10), artifact, masterRuns: loadMasterRuns(manifestDir) });
  console.log(report.summary);
  for (const e of report.errors) console.log(e.startsWith('file=') ? `::error ${e}` : `::error::${e}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report.summary}\n`);
  const result = arg(argv, '--json');
  if (result) { mkdirSync(dirname(result), { recursive: true }); writeFileSync(result, JSON.stringify({ exit: report.exit, errors: report.errors, timings }, null, 2)); }
  return report.exit;
}

if (import.meta.main) process.exit(await reportCommand(process.argv.slice(2), (arg(process.argv, '--mode') ?? 'gate') as Mode));
