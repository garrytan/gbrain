#!/usr/bin/env bun
/**
 * Trunk Dynamic CI wiring guard (registered in scripts/guards-manifest.tsv;
 * docs/ci-event-parity.md#trunk-dynamic-ci).
 *
 * A filter job runs trunk-io/dynamic-ci and writes one output per gated job;
 * a gated job runs unless its output is exactly 'false'. Merge and release
 * evidence (the full-ci dispatch, master pushes, the merge queue, schedules)
 * must never be filtered, and a filter outage must never skip a job. So, in
 * every workflow under .github/workflows:
 *
 *   - a filter job (any job with a trunk-io/dynamic-ci step) runs only with
 *     `if: github.event_name == 'pull_request'`, in a workflow that has a
 *     pull_request trigger or is reusable (workflow_call, where
 *     github.event_name is the caller's), with the action pinned to a commit SHA, the token
 *     from secrets.TRUNK_API_TOKEN, and `job-keys` either naming exactly the jobs
 *     its `outputs` re-export as `steps.<id>.outputs.<key>` or using a conditional
 *     `${{ <cond> && '<keys>' || '<keys>' }}` expression whose branches are non-empty,
 *     duplicate-free, and union to those exact outputs (with every `needs.<dep>`
 *     referenced in `<cond>` listed in the filter job's `needs`, every referenced
 *     output exported by `<dep>`, balanced quotes/parens, and no top-level `||`
 *     before `&&`), and `continue-on-error: true` plus a step timeout below the
 *     job's on that step, so a failed or hung step reads as "run";
 *   - a gated job (one whose key is a filter output and that needs the filter)
 *     has an `if` that is `!cancelled() && needs.<filter>.outputs.<key>
 *     != 'false'` or starts with that and ` && `, requires `needs.<other>.result == 'success'` for each
 *     other job it needs (what the implicit success() checked before), uses
 *     no other status function, and has no top-level || after the prefix;
 *   - every other job that needs a filter only reads its outputs: its `if`
 *     starts with always(), and it is not a filter output;
 *   - every filter output is a job that needs that filter, and no merge or
 *     release aggregate (full-suite, e2e-full-suite, test-status, e2e-status,
 *     executed-receipts, reused-full-suite, cheap-tier) is gated;
 *   - a filter job in a reusable workflow also carries job-level
 *     continue-on-error: true, since a failed job there fails the caller's call;
 *   - a reusable workflow with a filter declares an optional TRUNK_API_TOKEN
 *     secret, and every job in this repository that calls it passes that
 *     secret (or `secrets: inherit`) and explicitly grants pull-requests: read. A caller
 *     that forgets the token would never get a verdict: the filter fails open
 *     on every run, so nothing breaks and Trunk silently learns nothing.
 *
 * Fix: copy the form of an existing gated job in .github/workflows/test.yml.
 * Seam: GBRAIN_GUARD_ROOT (fixture tree root).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';

type Step = { id?: string; uses?: string; with?: Record<string, unknown>; 'continue-on-error'?: unknown; 'timeout-minutes'?: unknown };
type Job = { 'continue-on-error'?: unknown; 'timeout-minutes'?: unknown; if?: unknown; needs?: string | string[]; outputs?: Record<string, unknown>; steps?: Step[]; uses?: string; secrets?: unknown; permissions?: unknown };
type Workflow = { on?: unknown; permissions?: unknown; jobs?: Record<string, Job> };

const ROOT = process.env.GBRAIN_GUARD_ROOT ?? join(import.meta.dir, '..');
const ACTION = 'trunk-io/dynamic-ci@';
const NEVER_GATED = new Set(['full-suite', 'e2e-full-suite', 'test-status', 'e2e-status', 'executed-receipts', 'reused-full-suite', 'cheap-tier']);

const expr = (value: unknown) => String(value ?? '').trim().replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, '$1').replace(/\s+/g, ' ');
const needsOf = (job: Job) => (job.needs === undefined ? [] : Array.isArray(job.needs) ? job.needs : [job.needs]);
const hasTrigger = (on: unknown, trigger: string) =>
  on === trigger || (Array.isArray(on) && on.includes(trigger)) || (typeof on === 'object' && on !== null && trigger in on);
const hasFilter = (doc: Workflow) => Object.values(doc.jobs ?? {}).some(job => (job.steps ?? []).some(s => typeof s.uses === 'string' && s.uses.startsWith(ACTION)));

interface NeedRef { job: string; output?: string }

function scanExpr(expression: string): { balanced: boolean; topLevelOr: boolean } {
  let depth = 0;
  let quoted = false;
  let topOr = false;
  for (let i = 0; i < expression.length; i++) {
    const c = expression[i]!;
    if (c === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth < 0) return { balanced: false, topLevelOr: topOr };
    } else if (depth === 0 && c === '|' && expression[i + 1] === '|') {
      topOr = true;
    }
  }
  return { balanced: depth === 0 && !quoted, topLevelOr: topOr };
}

const topLevelOr = (expression: string) => scanExpr(expression).topLevelOr;

function readStaticProp(src: string, pos: number): { kind: 'prop'; name: string; end: number } | { kind: 'unsupported'; end: number } | { kind: 'none' } {
  let i = pos;
  while (i < src.length && /\s/.test(src[i]!)) i++;
  if (i >= src.length) return { kind: 'none' };
  if (src[i] === '.') {
    i++;
    while (i < src.length && /\s/.test(src[i]!)) i++;
    const m = src.slice(i).match(/^([A-Za-z_][\w-]*)/);
    return m ? { kind: 'prop', name: m[1]!, end: i + m[0].length } : { kind: 'unsupported', end: i };
  }
  if (src[i] === '[') {
    i++;
    while (i < src.length && /\s/.test(src[i]!)) i++;
    if (src[i] !== "'") return { kind: 'unsupported', end: i };
    i++;
    let name = '';
    while (i < src.length) {
      if (src[i] === "'") {
        if (src[i + 1] === "'") { name += "'"; i += 2; continue; }
        i++;
        break;
      }
      name += src[i++];
    }
    while (i < src.length && /\s/.test(src[i]!)) i++;
    return src[i] === ']' && name ? { kind: 'prop', name, end: i + 1 } : { kind: 'unsupported', end: i };
  }
  return { kind: 'none' };
}

function parseNeedRefs(expression: string): { refs: NeedRef[]; unsupported: boolean } {
  const refs: NeedRef[] = [];
  const seen = new Set<string>();
  let unsupported = false;
  let quoted = false;
  for (let i = 0; i < expression.length; i++) {
    if (expression[i] === "'") { quoted = !quoted; continue; }
    if (quoted) continue;
    if (expression.slice(i, i + 5).toLowerCase() !== 'needs') continue;
    if (i > 0 && /[\w.-]/.test(expression[i - 1]!)) continue;
    if (i + 5 < expression.length && /[\w-]/.test(expression[i + 5]!)) continue;
    const first = readStaticProp(expression, i + 5);
    if (first.kind !== 'prop') { unsupported = true; i += 4; continue; }
    const job = first.name;
    let end = first.end;
    let output: string | undefined;
    const second = readStaticProp(expression, end);
    if (second.kind === 'unsupported') unsupported = true;
    else if (second.kind === 'prop') {
      end = second.end;
      if (second.name.toLowerCase() === 'outputs') {
        const third = readStaticProp(expression, end);
        if (third.kind !== 'prop') unsupported = true;
        else { output = third.name; end = third.end; }
      }
    }
    const seenKey = `${job}\0${output ?? ''}`;
    if (!seen.has(seenKey)) {
      seen.add(seenKey);
      refs.push(output ? { job, output } : { job });
    }
    i = end - 1;
  }
  return { refs, unsupported };
}

function parseKeyList(csv: string): { keys: string[]; empty: boolean; emptySegment: boolean; duplicates: string[] } {
  const trimmed = csv.trim();
  if (!trimmed) return { keys: [], empty: true, emptySegment: false, duplicates: [] };
  const parts = trimmed.split(',').map(k => k.trim());
  const emptySegment = parts.some(k => k.length === 0);
  const keys = parts.filter(Boolean);
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const k of keys) {
    if (seen.has(k) && !duplicates.includes(k)) duplicates.push(k);
    seen.add(k);
  }
  return { keys: keys.sort(), empty: keys.length === 0, emptySegment, duplicates };
}

function checkJobKeys(at: string, raw: string, job: Job, jobs: Record<string, Job>, outputs: string[]): string[] {
  const problems: string[] = [];
  const trimmed = raw.trim();
  if (!trimmed.includes('${{') && !trimmed.includes('}}')) {
    const parsed = parseKeyList(trimmed);
    if (parsed.empty) problems.push(`${at}: job-keys is empty; an empty job-keys asks Trunk about every job in the workflow`);
    else if (parsed.emptySegment) problems.push(`${at}: job-keys contains an empty entry (${JSON.stringify(trimmed)})`);
    else if (parsed.duplicates.length) problems.push(`${at}: job-keys repeats [${parsed.duplicates.join(', ')}]`);
    else if (JSON.stringify(parsed.keys) !== JSON.stringify(outputs)) problems.push(`${at}: job-keys [${parsed.keys.join(', ')}] must name exactly the re-exported outputs [${outputs.join(', ')}]`);
    return problems;
  }
  const wrapped = trimmed.match(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/);
  if (!wrapped || wrapped[1]!.includes('${{') || wrapped[1]!.includes('}}')) {
    return [`${at}: conditional job-keys must be a single \${{ <cond> && '<keys>' || '<keys>' }} expression`];
  }
  const ternary = wrapped[1]!.replace(/\s+/g, ' ').match(/^([\s\S]+?)\s*&&\s*'([^']*)'\s*\|\|\s*'([^']*)'$/);
  if (!ternary) {
    return [`${at}: conditional job-keys must have the form \${{ <cond> && '<keys>' || '<keys>' }}`];
  }
  const [, cond, thenCsv, elseCsv] = ternary;
  const scan = scanExpr(cond!);
  if (!scan.balanced) problems.push(`${at}: conditional job-keys has unbalanced quotes or parentheses before &&`);
  if (scan.topLevelOr) problems.push(`${at}: wrap the condition in conditional job-keys in parentheses; a top-level || breaks the && ... || ... ternary`);
  const filterNeeds = needsOf(job);
  const { refs, unsupported } = parseNeedRefs(cond!);
  if (unsupported) problems.push(`${at}: conditional job-keys uses unsupported needs reference syntax; use static needs.<job> or needs.<job>.outputs.<name>`);
  for (const ref of refs) {
    if (!jobs[ref.job]) {
      problems.push(`${at}: job-keys references needs.${ref.job}, which names no job`);
      continue;
    }
    if (outputs.includes(ref.job)) {
      problems.push(`${at}: job-keys cannot depend on gated job ${ref.job}`);
      continue;
    }
    if (!filterNeeds.includes(ref.job)) {
      problems.push(`${at}: job-keys references needs.${ref.job}, so the filter job must list ${ref.job} in needs`);
    }
    if (ref.output && !Object.prototype.hasOwnProperty.call(jobs[ref.job]!.outputs ?? {}, ref.output)) {
      problems.push(`${at}: job-keys references needs.${ref.job}.outputs.${ref.output}, which ${ref.job} does not export`);
    }
  }
  const union = new Set<string>();
  let branchesValid = true;
  for (const [label, csv] of [['then', thenCsv!], ['else', elseCsv!]] as const) {
    const parsed = parseKeyList(csv);
    if (parsed.empty) {
      problems.push(`${at}: the ${label} branch of conditional job-keys is empty; an empty job-keys asks Trunk about every job in the workflow`);
      branchesValid = false;
    } else if (parsed.emptySegment) {
      problems.push(`${at}: the ${label} branch of conditional job-keys contains an empty entry (${JSON.stringify(csv)})`);
      branchesValid = false;
    } else if (parsed.duplicates.length) {
      problems.push(`${at}: the ${label} branch of conditional job-keys repeats [${parsed.duplicates.join(', ')}]`);
      branchesValid = false;
    } else {
      for (const k of parsed.keys) union.add(k);
    }
  }
  if (branchesValid) {
    const keys = [...union].sort();
    if (JSON.stringify(keys) !== JSON.stringify(outputs)) {
      problems.push(`${at}: job-keys [${keys.join(', ')}] must name exactly the re-exported outputs [${outputs.join(', ')}]`);
    }
  }
  return problems;
}

export function checkWorkflow(file: string, doc: Workflow): string[] {
  const problems: string[] = [];
  const jobs = doc.jobs ?? {};
  const filters = new Map<string, { stepId: string; outputs: string[] }>();
  for (const [key, job] of Object.entries(jobs)) {
    const step = (job.steps ?? []).find(s => typeof s.uses === 'string' && s.uses.startsWith(ACTION));
    if (!step) continue;
    const at = `${file} › ${key}`;
    if (expr(job.if) !== "github.event_name == 'pull_request'") problems.push(`${at}: the filter job must have if: github.event_name == 'pull_request' (got ${JSON.stringify(expr(job.if))}); on any other event it must be skipped so every gated job runs`);
    if (!hasTrigger(doc.on, 'pull_request') && !hasTrigger(doc.on, 'workflow_call')) problems.push(`${at}: the workflow has no pull_request trigger and is not a reusable workflow, so it carries merge or release evidence and must not filter jobs`);
    if (hasTrigger(doc.on, 'workflow_call') && job['continue-on-error'] !== true) problems.push(`${at}: a filter job in a reusable workflow needs job-level continue-on-error: true; a failed job there (a lost runner, the job timeout) fails the caller's call even though its gated jobs ran`);
    if (!/^trunk-io\/dynamic-ci@[0-9a-f]{40}$/.test(step.uses!)) problems.push(`${at}: pin ${step.uses} to a full commit SHA`);
    if (String(step.with?.token ?? '').trim() !== '${{ secrets.TRUNK_API_TOKEN }}') problems.push(`${at}: the token must be \${{ secrets.TRUNK_API_TOKEN }}`);
    if (step['continue-on-error'] !== true) problems.push(`${at}: the dynamic-ci step needs continue-on-error: true, so a failed step leaves the outputs empty (run) instead of a red check on the head`);
    if (!(Number(step['timeout-minutes']) > 0 && Number(step['timeout-minutes']) < Number(job['timeout-minutes'] ?? 360))) problems.push(`${at}: the dynamic-ci step needs a timeout-minutes below the job's, so a hanging Trunk call times out the step (absorbed by continue-on-error) before it times out the job`);
    if (!step.id) { problems.push(`${at}: the dynamic-ci step needs an id`); continue; }
    const outputs = Object.keys(job.outputs ?? {}).sort();
    problems.push(...checkJobKeys(at, String(step.with?.['job-keys'] ?? ''), job, jobs, outputs));
    for (const out of outputs) {
      const want = `\${{ steps.${step.id}.outputs.${out} }}`;
      if (String(job.outputs![out]).trim() !== want) problems.push(`${at}: output ${out} must be ${want}`);
    }
    filters.set(key, { stepId: step.id, outputs });
  }
  for (const [filter, { outputs }] of filters) {
    for (const out of outputs) {
      if (!jobs[out]) problems.push(`${file} › ${filter}: output ${out} names no job`);
      else if (!needsOf(jobs[out]!).includes(filter)) problems.push(`${file} › ${out}: a gated job must list ${filter} in needs`);
      if (NEVER_GATED.has(out)) problems.push(`${file} › ${out}: merge and release aggregates are never gated by Dynamic CI`);
    }
  }
  for (const [key, job] of Object.entries(jobs)) {
    const needs = needsOf(job);
    for (const filter of needs.filter(n => filters.has(n))) {
      const at = `${file} › ${key}`;
      const condition = expr(job.if);
      if (!filters.get(filter)!.outputs.includes(key)) {
        if (!condition.startsWith('always()')) problems.push(`${at}: needs ${filter} but is not one of its outputs; only an aggregate whose if starts with always() may read the verdicts`);
        continue;
      }
      const gate = `!cancelled() && needs.${filter}.outputs.${key} != 'false'`;
      const prefix = `${gate} && `;
      if (condition !== gate && !condition.startsWith(prefix)) {
        problems.push(`${at}: a gated job's if must start with "${prefix}" (got ${JSON.stringify(condition)}); without !cancelled() a skipped or failed filter skips the job, and only an exact 'false' verdict may skip it`);
        continue;
      }
      const rest = condition === gate ? '' : condition.slice(prefix.length);
      if (/\b(?:always|success|failure|cancelled)\(\)/.test(rest)) problems.push(`${at}: no other status function may follow the gate prefix`);
      if (topLevelOr(rest)) problems.push(`${at}: wrap the condition after the gate prefix in parentheses; a top-level || would run the job past a 'false' verdict or a failed need`);
      for (const other of needs.filter(n => n !== filter)) {
        if (!rest.includes(`needs.${other}.result == 'success'`)) problems.push(`${at}: add needs.${other}.result == 'success' after the gate prefix; !cancelled() drops the implicit success() that kept the job from running when ${other} failed`);
      }
    }
  }
  return problems;
}

export function checkCallers(docs: Record<string, Workflow>): string[] {
  const problems: string[] = [];
  for (const [file, doc] of Object.entries(docs)) {
    if (!hasFilter(doc) || !hasTrigger(doc.on, 'workflow_call')) continue;
    const call = (doc.on as Record<string, { secrets?: Record<string, { required?: unknown }> } | null>).workflow_call;
    const declared = call?.secrets?.TRUNK_API_TOKEN;
    if (!declared || declared.required !== false) problems.push(`${file}: a reusable workflow with a Dynamic CI filter must declare on.workflow_call.secrets.TRUNK_API_TOKEN with required: false, so a caller without it still runs every job`);
    for (const [caller, callerDoc] of Object.entries(docs)) {
      for (const [key, job] of Object.entries(callerDoc.jobs ?? {})) {
        if (String(job.uses ?? '').replace(/@.*$/, '') !== `./.github/workflows/${file}`) continue;
        const at = `${caller} › ${key}`;
        const secrets = job.secrets as Record<string, unknown> | string | undefined;
        if (secrets !== 'inherit' && String((secrets as Record<string, unknown> | undefined)?.TRUNK_API_TOKEN ?? '').trim() !== '${{ secrets.TRUNK_API_TOKEN }}') problems.push(`${at}: calls ${file}, whose Dynamic CI filter needs the token; pass secrets: TRUNK_API_TOKEN: \${{ secrets.TRUNK_API_TOKEN }}, or it fails open on every run and Trunk never gets a verdict`);
        const permissions = (job.permissions ?? callerDoc.permissions) as Record<string, unknown> | string | undefined;
        const grants = permissions === 'read-all' || permissions === 'write-all' || (typeof permissions === 'object' && permissions !== null && ['read', 'write'].includes(String(permissions['pull-requests'])));
        if (!grants) problems.push(`${at}: calls ${file}, whose Dynamic CI filter job asks for pull-requests: read; grant it explicitly on this job, since a called workflow cannot raise its caller's permissions and the repository default may be none`);
      }
    }
  }
  return problems;
}

if (import.meta.main) {
  const dir = join(ROOT, '.github/workflows');
  const files = existsSync(dir) ? readdirSync(dir).filter(f => /\.ya?ml$/.test(f)).sort() : [];
  const docs = Object.fromEntries(files.map(f => [f, load(readFileSync(join(dir, f), 'utf8')) as Workflow]));
  const problems = [...files.flatMap(f => checkWorkflow(f, docs[f]!)), ...checkCallers(docs)];
  if (problems.length) {
    console.error(`check-dynamic-ci: ${problems.length} problem(s)\n${problems.map(p => `  ✗ ${p}`).join('\n')}\nFix: copy the form of an existing gated job in .github/workflows/test.yml (docs/ci-event-parity.md#trunk-dynamic-ci).`);
    process.exit(1);
  }
  console.log(`check-dynamic-ci: ok (${files.length} workflows)`);
}
