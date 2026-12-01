/**
 * R131 panel check of live recall phase 2's counted judge, GPT-6 Astra, on claude-opus-5-5 and particle-1 answers
 * (docs/benchmarks/2026-11-30-r131-live-recall-panel-check-preregistration.md).
 *
 *   bun eval/runner/live-recall/panel-check.ts label --run <phase 2 run dir> --out <dir> --budget-ledger <file>
 *       --budget-usd <n> (--paid-window <unit> --window-cap-usd <n> | --keyless-upstream <loopback url>) [--pilot <n>]
 *
 * It runs on the machine that holds the run, because the questions, gold answers and answers come from private
 * notes. From the run's records it draws, seeded, 60 answered claude-opus-5-5 episodes and 60 answered particle-1
 * episodes that Astra judged `ok` after the answer (oversampled from 100 so a handful of `cant_tell` ties still clears
 * PANEL_MIN_LABELS = 100 under R138 family-weighted voting), and has the R131 panel less Astra's family (Gemini 4 Neon,
 * Gemini 4 Carbon and Claude Opus 5.5) label each blind: correct or not, against the gold answer and its required facts.
 * On paid runs it verifies `--run` matches the counted phase 2 scorecard before opening the ledger or sending any vote.
 * A voter
 * sees the question, the gold answer and the answer with every page slug and bracketed citation replaced, and no page
 * text. The labelling runs through stats/panel-run.ts (paid window, ledger, lock, vote log).
 *
 * Everything item-level stays in --out, which only its owner can read: items.local.json, the vote log and
 * panel-check.local.json (pilot.local.json for a pilot). What may leave the machine is summary.json (pilot-summary.json
 * for a pilot), which it also prints: the check's counts, kappa and interval, counts per class and per answering model,
 * failed votes and the voters' token usage. The paid window's spending limit, the ledger's spend and the check's
 * disclosure line stay in the .local.json reports. A keyless run adds `.keyless` before each file's extension.
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ledgerStatus } from '../budget-ledger.ts';
import { cohenKappa } from '../stats/agreement.ts';
import { seededRandom } from '../stats/paired.ts';
import { CANT_TELL, labelWithPanel, panelFor, panelJudgeCheck, type PanelItem, type PanelTask } from '../stats/panel.ts';
import { flag, labelRun, pilotItems } from '../stats/panel-run.ts';
import type { AnswerRecord, JudgeRecord, Task } from './task-arms.ts';
import { judgeFor } from './task-judge.ts';
import { loadRecords, paths, readRun, runTasksOf } from './tasks.ts';

const ROOT = resolve(import.meta.dir, '../../..');
export const PREREGISTRATION = 'docs/benchmarks/2026-11-30-r131-live-recall-panel-check-preregistration.md';
export const COUNTED_SCORECARD = 'docs/benchmarks/2026-11-09-live-recall-phase2/scorecard.json';
export const JUDGE = 'gpt-6-astra';
export const PANEL_JUDGE = 'openai:gpt-6-astra';
export const MODELS = ['claude-opus-5-5', 'particle-1'] as const;
export const PER_MODEL = 60;
export const SEED = 4259;
export const MIN_PER_CLASS = 10;

export const TASK: PanelTask = {
  instructions: [
    "Decide whether an answer to a question about a person's notes is correct, against a reference answer written by someone who read the notes.",
    'The answer is correct when it states every required fact listed with the reference answer; wording may differ, but the meaning must match.',
    'It is not correct when it leaves out any required fact or states something that conflicts with one; an answer that says it does not know is not correct unless it still states every required fact.',
    'Citations were replaced with [page] and are not part of the decision.',
  ].join(' '),
  labels: ['correct', 'not_correct'],
};

/** The answer with every bracketed citation that names a page, and every page slug the episode saw or cited, replaced. */
export function stripSlugs(answer: string, slugs: readonly string[]): string {
  const named = [...new Set(slugs.filter(Boolean))].sort((a, b) => b.length - a.length);
  let out = answer.replace(/\[[^\]\n]*\]/g, m => (m.includes('/') || named.some(s => m.includes(s)) ? '[page]' : m));
  for (const slug of named) out = out.replace(new RegExp(`(?<![\\w/-])${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w/-])`, 'g'), '[page]');
  return out;
}

export function reference(gold: Task['gold_answer']): string {
  return [gold.text, '', 'Required facts:', ...gold.required_facts.map(f => `- ${f.fact}`),
    ...(gold.acceptable_variants?.length ? ['', 'Acceptable variants of the reference answer:', ...gold.acceptable_variants.map(v => `- ${v}`)] : [])].join('\n');
}

export interface Drawn {
  items: PanelItem[];
  verdicts: Array<{ id: string; label: string; model: string }>;
  eligible: Record<string, number>;
  cellCounts: Record<string, { eligible: number; correct: number }>;
}

/** The seeded draw: perModel (default PER_MODEL) answered episodes per model whose counted Astra judgement is ok and newer than the answer. */
export function drawItems(dir: string, perModel = PER_MODEL): Drawn {
  const tasks = new Map(runTasksOf(readRun(dir)).map(t => [t.id, t]));
  const answers = new Map<string, AnswerRecord>(), judges = new Map<string, JudgeRecord>();
  for (const r of loadRecords(paths(dir).records).records) {
    if (r.kind === 'answer') answers.set(r.key, r);
    else if (r.kind === 'judge') judges.set(r.key, r);
  }
  const items: PanelItem[] = [], verdicts: Drawn['verdicts'] = [], eligible: Record<string, number> = {};
  const cellCounts: Record<string, { eligible: number; correct: number }> = {};
  for (const model of MODELS) {
    if (judgeFor(model) !== JUDGE) throw new Error(`${model}'s counted judge is ${judgeFor(model)}, not ${JUDGE}`);
    const pool = [...answers.values()].filter(a => {
      const j = judges.get(a.key);
      return a.model === model && a.status === 'answered' && tasks.has(a.task) && j?.judge === JUDGE && j.status === 'ok' && j.derived !== null && j.at >= a.at;
    }).sort((a, b) => (a.key < b.key ? -1 : 1));
    eligible[model] = pool.length;
    for (const a of pool) {
      const key = `${a.form}|${a.arm}|${a.model}`;
      const c = (cellCounts[key] ??= { eligible: 0, correct: 0 });
      c.eligible++;
      if (judges.get(a.key)!.derived!.correct) c.correct++;
    }
    if (pool.length < perModel) throw new Error(`${model} has ${pool.length} eligible answers; the draw needs ${perModel}`);
    const rng = seededRandom(SEED);
    for (let i = pool.length - 1; i > 0; i--) { const k = Math.floor(rng() * (i + 1)); [pool[i], pool[k]] = [pool[k]!, pool[i]!]; }
    for (const a of pool.slice(0, perModel)) {
      const task = tasks.get(a.task)!;
      const id = createHash('sha256').update(a.key).digest('hex').slice(0, 16);
      items.push({ id, question: task.forms[a.form], reference: reference(task.gold_answer), answer: stripSlugs(a.answer, [...a.cited, ...a.slugs_seen]) || '(empty)' });
      verdicts.push({ id, label: judges.get(a.key)!.derived!.correct ? 'correct' : 'not_correct', model });
    }
  }
  return { items, verdicts, eligible, cellCounts };
}

/** SHA-256 fingerprint of a live-recall source run directory's run.json and records.local.jsonl. */
export function fingerprintSourceRun(dir: string): string {
  const p = paths(dir);
  const h = createHash('sha256');
  h.update('run.json\0').update(readFileSync(p.run)).update('\0');
  h.update('records.local.jsonl\0').update(readFileSync(p.records)).update('\0');
  return h.digest('hex');
}

interface Phase2Scorecard {
  run: { started_at: string; finished_at: string | null; runner_commit: string; harness_digest: string; gbrain_loaded_commit: string; tool_defs_digest: string; control: boolean; labellers: unknown };
  tasks: { sha_prefix: string; kept_at_run: number };
  cells: Record<string, Record<string, Record<string, { counted: number; rates: { no_answer: { k: number }; correct: { k: number } } }>>>;
}

/**
 * Verifies `--run` is the counted live-recall phase 2 run named in the published scorecard: run timestamps, identity
 * hashes, task prefix and kept task count, non-control non-labeller mode, and per-cell eligible and Astra-correct
 * counts across every form, arm and model.
 */
export function verifyCountedPhase2Run(dir: string, drawn: Pick<Drawn, 'eligible' | 'cellCounts'>, scorecardPath = join(ROOT, COUNTED_SCORECARD)): void {
  const run = readRun(dir);
  const sc = JSON.parse(readFileSync(scorecardPath, 'utf8')) as Phase2Scorecard;
  const id = (run.identity ?? {}) as Record<string, unknown>;
  const problems: string[] = [];
  if (id.control !== false) problems.push(`identity.control is ${JSON.stringify(id.control)}, expected false`);
  if (id.labellers !== null) problems.push(`identity.labellers is ${JSON.stringify(id.labellers)}, expected null`);
  for (const field of ['started_at', 'finished_at', 'runner_commit', 'harness_digest', 'gbrain_loaded_commit', 'tool_defs_digest'] as const) {
    if (id[field] !== sc.run[field]) problems.push(`identity.${field} is ${JSON.stringify(id[field])}, expected ${JSON.stringify(sc.run[field])}`);
  }
  if (typeof run.tasks_sha256 !== 'string' || !run.tasks_sha256.startsWith(sc.tasks.sha_prefix)) {
    problems.push(`tasks_sha256 ${JSON.stringify(run.tasks_sha256)} does not match counted prefix ${sc.tasks.sha_prefix}`);
  }
  if (!Array.isArray(run.kept_ids) || run.kept_ids.length !== sc.tasks.kept_at_run) {
    problems.push(`kept_ids has ${Array.isArray(run.kept_ids) ? run.kept_ids.length : 'invalid'} tasks, expected ${sc.tasks.kept_at_run}`);
  }
  const expectedEligible: Record<string, number> = {};
  for (const form of ['paraphrase', 'exact']) {
    for (const [armName, arm] of Object.entries(sc.cells[form] ?? {})) {
      for (const model of MODELS) {
        const cell = arm[model];
        if (!cell) continue;
        const wantEligible = cell.counted - cell.rates.no_answer.k;
        const wantCorrect = cell.rates.correct.k;
        expectedEligible[model] = (expectedEligible[model] ?? 0) + wantEligible;
        const got = drawn.cellCounts[`${form}|${armName}|${model}`] ?? { eligible: 0, correct: 0 };
        if (got.eligible !== wantEligible) problems.push(`cell ${form}/${armName}/${model} eligible is ${got.eligible}, expected ${wantEligible}`);
        if (got.correct !== wantCorrect) problems.push(`cell ${form}/${armName}/${model} correct is ${got.correct}, expected ${wantCorrect}`);
      }
    }
  }
  for (const model of MODELS) {
    if (drawn.eligible[model] !== expectedEligible[model]) {
      problems.push(`eligible[${model}] is ${drawn.eligible[model]}, expected ${expectedEligible[model]}`);
    }
  }
  if (problems.length) throw new Error(`--run (${dir}) does not match the counted live recall phase 2 scorecard (${COUNTED_SCORECARD}): ${problems.join('; ')}`);
}

/** Summed numeric usage fields per voter, from the vote log. */
function usageByVoter(path: string): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split('\n').filter(Boolean)) {
    const v = JSON.parse(line) as { model: string; usage: Record<string, unknown> | null };
    const sum = (out[v.model] ??= { votes: 0 });
    sum.votes!++;
    for (const [k, n] of Object.entries(v.usage ?? {})) if (typeof n === 'number') sum[k] = (sum[k] ?? 0) + n;
  }
  return out;
}

const local = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 1) + '\n', { mode: 0o600 });

export async function main(argv: string[]) {
  const [cmd] = argv;
  const dir = flag(argv, '--run'), out = flag(argv, '--out');
  if (cmd !== 'label' || !dir || !out) throw new Error('usage: panel-check.ts label --run <run dir> --out <dir> ...');
  mkdirSync(out, { recursive: true, mode: 0o700 });
  chmodSync(out, 0o700);
  const drawn = drawItems(dir);
  const sourceFingerprint = fingerprintSourceRun(dir);
  const pilot = flag(argv, '--pilot');
  const items = pilot === undefined ? drawn.items : pilotItems(drawn.items, Number(pilot));
  await labelRun(argv, out, {
    what: 'live recall panel-check label', runner: 'r131-live-recall-panel', preregistration: PREREGISTRATION, root: ROOT, labels: TASK.labels,
    sourceFingerprint, voters: panelFor(PANEL_JUDGE), verifySource: ({ upstream }) => { if (upstream === null) verifyCountedPhase2Run(dir, drawn); },
  }, async r => {
    local(join(out, `items${r.suffix}.local.json`), drawn.items);
    const panel = await labelWithPanel({ judge: PANEL_JUDGE, task: TASK, items, voter: r.voter, seed: SEED });
    if (r.exhausted()) {
      console.error(`paused at the ledger cap (${r.ledgerPath}): no report written; extend the cap or open a budget within what the ledger has left, and rerun`);
      process.exitCode = 8;
      return;
    }
    const status = ledgerStatus({ ledgerPath: r.ledgerPath, runId: r.runId });
    const failedVotes = Object.fromEntries(panel.voters.map(m => [m.model, panel.labels.filter(l => l.votes.find(v => v.model === m.model)?.label == null).length]));
    const base = {
      preregistration: PREREGISTRATION, attestation: r.attestation, window: r.window && { unit: r.window.unit }, keyless: r.upstream !== null, source_fingerprint: r.sourceFingerprint, judge: PANEL_JUDGE, voters: panel.voters.map(m => m.model), seed: SEED,
      eligible: drawn.eligible, items: items.length, failed_votes: failedVotes, votes_sent_this_run: r.sent(),
      usage: usageByVoter(join(out, r.upstream === null ? 'votes.jsonl' : 'votes.keyless.jsonl')),
    };
    const spend = { window: r.window, ledger: { run_committed_usd: status.run?.committed_usd ?? null, ledger_committed_usd: status.totals.committed_usd } };
    if (pilot !== undefined) {
      local(join(out, `pilot${r.suffix}.local.json`), { ...base, ...spend, errors: panel.labels.flatMap(l => l.votes.filter(v => v.error).map(v => ({ id: l.id, model: v.model, error: v.error }))) });
      writeFileSync(join(out, `pilot-summary${r.suffix}.json`), JSON.stringify(base, null, 1) + '\n');
      console.log(JSON.stringify(base));
      if (Object.values(failedVotes).some(n => n > 0)) process.exitCode = 7;
      return;
    }
    const verdicts = new Map(drawn.verdicts.map(v => [v.id, v.label]));
    const check = panelJudgeCheck({ judge: PANEL_JUDGE, voters: panel.voters, labels: panel.labels, verdicts, classes: TASK.labels, minPerClass: MIN_PER_CLASS });
    const answeredBy = new Map(drawn.verdicts.map(v => [v.id, v.model]));
    const counted = panel.labels.filter(l => l.label !== CANT_TELL);
    const perModel = Object.fromEntries(MODELS.map(model => {
      const rows = counted.filter(l => answeredBy.get(l.id) === model);
      const k = cohenKappa(rows.map(l => l.label), rows.map(l => verdicts.get(l.id)!), { classes: TASK.labels, minPerClass: 1 });
      return [model, { n: k.n, kappa: k.kappa, ci95: k.ci95, counts: k.counts, refusal: k.refusal }];
    }));
    const agreement = Object.fromEntries(TASK.labels.flatMap(p => TASK.labels.map(j => [`panel_${p}__judge_${j}`, counted.filter(l => l.label === p && verdicts.get(l.id) === j).length])));
    const { disclosure, ...published } = check;
    const summary = { ...base, check: { ...published, kappa: { n: check.kappa.n, kappa: check.kappa.kappa, ci95: check.kappa.ci95, po: check.kappa.po, counts: check.kappa.counts, refusal: check.kappa.refusal } }, agreement, per_answering_model: perModel };
    local(join(out, `panel-check${r.suffix}.local.json`), { ...summary, ...spend, check: { ...summary.check, disclosure }, task: TASK, labels: panel.labels.map(l => ({ id: l.id, answered_by: answeredBy.get(l.id), label: l.label, judge: verdicts.get(l.id), votes: l.votes })) });
    writeFileSync(join(out, `summary${r.suffix}.json`), JSON.stringify(summary, null, 1) + '\n');
    console.log(JSON.stringify(summary));
    if (!check.passes) process.exitCode = 7;
  });
}

if (import.meta.main) main(process.argv.slice(2)).catch(e => { console.error(e instanceof Error ? e.message : String(e)); process.exit(2); });
