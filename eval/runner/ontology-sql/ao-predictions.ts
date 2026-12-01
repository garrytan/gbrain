/**
 * NVIDIA harness rollouts to our Prediction rows (types.ts), for the C1 and AO arms ao-arm.sh runs.
 *
 * auto-ontology-eval writes one Gym rollout row per question it finished (scripts/run_gym_arm.sh <out>.jsonl) and
 * lists every question it dispatched in <out>_materialized_inputs.jsonl. Each row carries the question, its db_id,
 * the SQL its verifier extracted (`extracted_sql`) and a `failure_reason` from ontology_sql_eval/gym/exec_match.py
 * FailureCode. This module maps them without scoring anything: score.py scores every arm with one rule.
 *
 *   extracted_sql present                       answered
 *   no_model_output, no_sql_extracted           no_output (a scored miss)
 *   unknown_error or a non-empty agent_error    harness_error (never scored)
 *   a row Gym marked with _ng_failure_class     transport_error (never scored; the /run failed)
 *   dispatched but no row                       transport_error (failed or never ran)
 *
 * Gym's task ids (`<dataset>-<question_id>`) are not ours, so each row is joined to our OsqlTask by db_id and the exact
 * question text. FDABench repeats some questions on one database under different ids, so a key that matches several
 * narrows to the one whose question id matches (NVIDIA's `fdabench-FDA0805` and our `fdabench-lite-FDA0805`). A row
 * that still matches no task, or more than one, refuses the whole conversion (OSQL_TASK_JOIN) rather than guessing. Token counts come from the AO arm's agent_* fields (model_routing.py captured_usage) or the control
 * arm's Responses usage; dollars stay null here, because the proxy's request log is the cost record.
 *
 * ao-arm.sh also uses it to choose what NVIDIA's harness runs: `select` keeps exactly the questions in our --tasks file
 * (after --task-ids and --limit) in NVIDIA's task file, joined the same way and refusing a question it cannot find
 * once; `retry` writes the task rows of questions whose first attempt failed in transport or the harness, for one
 * retry pass; `final` keeps the highest attempt per question; `refusals` counts the metering proxy's budget refusals.
 *
 * CLI:
 *   bun eval/runner/ontology-sql/ao-predictions.ts --raw <rollouts.jsonl> --tasks <OsqlTask jsonl> --arm C1|AO \
 *     --model <model> --evidence-condition with-evidence|no-evidence --variant matched|as-shipped [--attempt 1] --out <predictions.jsonl>
 *   bun eval/runner/ontology-sql/ao-predictions.ts select --gym-tasks <tasks.jsonl> --tasks <OsqlTask jsonl> [--task-ids <file>]
 *     [--limit N] --out-gym <tasks.jsonl> --out-tasks <OsqlTask jsonl>
 *   bun eval/runner/ontology-sql/ao-predictions.ts retry --gym-tasks <tasks.jsonl> --tasks <OsqlTask jsonl> --predictions <jsonl>
 *     --out-gym <tasks.jsonl> --out-tasks <OsqlTask jsonl>
 *   bun eval/runner/ontology-sql/ao-predictions.ts final --out <predictions.jsonl> --attempts-out <attempts.jsonl> <attempt jsonl>...
 *   bun eval/runner/ontology-sql/ao-predictions.ts refusals --request-log <proxy-requests.jsonl>
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { RequestLogLine } from '../harness-metering-proxy.ts';
import type { ArmId, EvidenceCondition, OsqlTask, Prediction, UnitOutcome } from './types.ts';

export class TaskJoinRefusal extends Error {
  readonly code = 'OSQL_TASK_JOIN';
  constructor(readonly problems: string[]) {
    super(`OSQL_TASK_JOIN: ${problems.length} rollout row(s) match no single task; no predictions were written. Fix: pass the --tasks file built from the same dataset revision NVIDIA's harness read\n${problems.slice(0, 20).map(p => `  - ${p}`).join('\n')}`);
    this.name = 'TaskJoinRefusal';
  }
}

const readJsonl = (path: string): Record<string, any>[] => readFileSync(path, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const key = (dbId: unknown, question: unknown) => `${String(dbId)}\u0000${String(question ?? '').trim()}`;

export class TaskSelectRefusal extends Error {
  readonly code = 'OSQL_TASK_SELECT';
  constructor(readonly what: string) { super(`OSQL_TASK_SELECT: ${what}; nothing was written. Fix: pass --task-ids naming each task of --tasks once`); this.name = 'TaskSelectRefusal'; }
}

export interface ConvertOptions {
  arm: Extract<ArmId, 'C1' | 'AO'>; model: string; evidenceCondition: EvidenceCondition; variant?: 'matched' | 'as-shipped'; attempt?: number;
  /** Every task given was sent to NVIDIA's harness (ao-arm.sh's selected tasks): one with no row at all is a transport error. */
  allDispatched?: boolean;
}

/** Our tasks to run, in file order: those named in `ids` (each exactly once, each a task of the file), then the first `limit`. */
export function selectTasks(tasks: OsqlTask[], ids: string[] | null, limit: number | null): OsqlTask[] {
  let out = tasks;
  if (ids) {
    const known = new Set(tasks.map(t => t.id));
    const unknown = ids.filter(id => !known.has(id));
    if (unknown.length) throw new TaskSelectRefusal(`${unknown.length} task id(s) are not in --tasks (first: ${unknown[0]})`);
    if (new Set(ids).size !== ids.length) throw new TaskSelectRefusal('--task-ids names a task twice');
    const wanted = new Set(ids);
    out = tasks.filter(t => wanted.has(t.id));
  }
  return limit === null ? out : out.slice(0, limit);
}

/** A task's own question id (`fdabench-lite-FDA0805` is FDA0805), and NVIDIA's for a row (`fdabench-FDA0805`, or its `id`). */
const ourQuestionId = (t: OsqlTask) => t.id.slice(t.dataset.length + 1);
const nvidiaQuestionId = (r: Record<string, any>) => (typeof r.task_id === 'string' && r.task_id.includes('-') ? r.task_id.slice(r.task_id.indexOf('-') + 1) : String(r.id ?? ''));

/** Several matches on db_id and question (FDABench repeats questions under different ids) narrow to the one whose question id matches. */
function narrow<T>(found: T[], same: (x: T) => boolean): T[] {
  return found.length > 1 ? found.filter(same) : found;
}

/** NVIDIA's task rows for exactly these tasks, in task order; a task with no row, or more than one, refuses. */
export function gymRowsFor(gymRows: Record<string, any>[], tasks: OsqlTask[]): Record<string, any>[] {
  const byKey = new Map<string, Record<string, any>[]>();
  for (const r of gymRows) byKey.set(key(r.db_id, r.question), [...(byKey.get(key(r.db_id, r.question)) ?? []), r]);
  const problems: string[] = [];
  const out = tasks.flatMap(t => {
    const found = narrow(byKey.get(key(t.db_id, t.question)) ?? [], r => nvidiaQuestionId(r) === ourQuestionId(t));
    if (found.length !== 1) { problems.push(`${t.id}: ${found.length} rows of NVIDIA's task file have db_id ${t.db_id}, this question and its question id`); return []; }
    return found;
  });
  if (problems.length) throw new TaskJoinRefusal(problems);
  return out;
}

/** The questions to run again, as our tasks and NVIDIA's rows: those whose prediction failed in transport or the harness (never a scored miss). */
export function retrySet(gymRows: Record<string, any>[], tasks: OsqlTask[], predictions: Prediction[]): { tasks: OsqlTask[]; rows: Record<string, any>[] } {
  const failed = new Set(predictions.filter(p => p.outcome === 'transport_error' || p.outcome === 'harness_error').map(p => p.task_id));
  const again = tasks.filter(t => failed.has(t.id));
  return { tasks: again, rows: gymRowsFor(gymRows, again) };
}

/** The highest attempt per question; two rows for one attempt of one question refuse. */
export function finalPredictions(attempts: Prediction[]): Prediction[] {
  const best = new Map<string, Prediction>();
  for (const p of attempts) {
    const k = [p.task_id, p.arm, p.model, p.evidence_condition, p.variant ?? 'matched'].join('|');
    const prior = best.get(k);
    if (prior && prior.attempt === p.attempt) throw new TaskSelectRefusal(`two rows for attempt ${p.attempt} of ${p.task_id}`);
    if (!prior || p.attempt > prior.attempt) best.set(k, p);
  }
  return [...best.values()];
}

/** Budget refusals in a proxy request log (a particle resend refusal, status 409, is not one). */
export function budgetRefusals(requestLogPath: string): number {
  if (!existsSync(requestLogPath)) return 0;
  return readJsonl(requestLogPath).filter(l => (l as RequestLogLine).refused && (l as RequestLogLine).status !== 409).length;
}

/** One Prediction per dispatched question. `dispatched` is the materialized inputs file's rows; null when Gym wrote none. */
export function gymRolloutsToPredictions(rows: Record<string, any>[], dispatched: Record<string, any>[] | null, tasks: OsqlTask[], options: ConvertOptions): Prediction[] {
  const byKey = new Map<string, OsqlTask[]>();
  for (const t of tasks) byKey.set(key(t.db_id, t.question), [...(byKey.get(key(t.db_id, t.question)) ?? []), t]);
  const problems: string[] = [];
  const taskOf = (row: Record<string, any>) => {
    const found = narrow(byKey.get(key(row.db_id, row.question)) ?? [], t => ourQuestionId(t) === nvidiaQuestionId(row));
    if (found.length !== 1) { problems.push(`${row.task_id ?? row.id}: ${found.length} tasks have db_id ${row.db_id} and this question`); return null; }
    return found[0];
  };
  const base = (task: OsqlTask): Omit<Prediction, 'sql' | 'outcome'> => ({
    task_id: task.id, dataset: task.dataset, arm: options.arm, model: options.model, evidence_condition: options.evidenceCondition,
    attempt: options.attempt ?? 1, tool_calls: 0, sql_runs: 0, usage: { input_tokens: 0, output_tokens: 0, usd: null },
    ...(options.variant ? { variant: options.variant } : {}),
  });
  const out: Prediction[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const task = taskOf(row);
    if (!task) continue;
    seen.add(String(row.task_id ?? row.id));
    const usage = options.arm === 'AO'
      ? { input_tokens: num(row.agent_input_tokens), output_tokens: num(row.agent_output_tokens), usd: null }
      : { input_tokens: num(row.response?.usage?.input_tokens), output_tokens: num(row.response?.usage?.output_tokens), usd: null };
    const reason = typeof row.failure_reason === 'string' ? row.failure_reason : null;
    const sql = typeof row.extracted_sql === 'string' && row.extracted_sql.trim() ? row.extracted_sql : null;
    let outcome: UnitOutcome;
    let error: string | undefined;
    if (row._ng_failure_class !== undefined) { outcome = 'transport_error'; error = `gym failure class ${row._ng_failure_class}`; }
    else if (reason === 'unknown_error' || (typeof row.agent_error === 'string' && row.agent_error)) { outcome = 'harness_error'; error = row.agent_error || reason!; }
    else if (sql) outcome = 'answered';
    else { outcome = 'no_output'; error = reason ?? undefined; }
    out.push({ ...base(task), usage, sql: outcome === 'answered' ? sql : null, outcome, ...(error ? { error } : {}) });
  }
  for (const input of dispatched ?? []) {
    if (seen.has(String(input.task_id ?? input.id))) continue;
    const task = taskOf(input);
    if (task) out.push({ ...base(task), sql: null, outcome: 'transport_error', error: 'dispatched by NVIDIA\'s harness with no rollout row (failed or never ran)' });
  }
  if (options.allDispatched) {
    const have = new Set(out.map(p => p.task_id));
    for (const task of tasks) if (!have.has(task.id)) out.push({ ...base(task), sql: null, outcome: 'transport_error', error: 'selected for NVIDIA\'s harness with no rollout row and no dispatch record (failed or never ran)' });
  }
  if (problems.length) throw new TaskJoinRefusal(problems);
  return out;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const need = (name: string) => flag(name) ?? (console.error(`ao-predictions: ${name} is required`), process.exit(2));
  const jsonl = (rows: unknown[]) => rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
  try {
    if (argv[0] === 'select') {
      const limit = flag('--limit');
      if (limit !== undefined && !/^[1-9][0-9]*$/.test(limit)) throw new TaskSelectRefusal('--limit needs a whole number of at least 1');
      const ids = flag('--task-ids') ? readFileSync(flag('--task-ids')!, 'utf8').split('\n').map(s => s.trim()).filter(Boolean) : null;
      const tasks = selectTasks(readJsonl(need('--tasks')) as OsqlTask[], ids, limit === undefined ? null : Number(limit));
      if (!tasks.length) throw new TaskSelectRefusal('no task is selected');
      const rows = gymRowsFor(readJsonl(need('--gym-tasks')), tasks);
      writeFileSync(need('--out-tasks'), jsonl(tasks));
      writeFileSync(need('--out-gym'), jsonl(rows));
      console.log(`ao-predictions: selected ${rows.length} questions`);
    } else if (argv[0] === 'retry') {
      const again = retrySet(readJsonl(need('--gym-tasks')), readJsonl(need('--tasks')) as OsqlTask[], readJsonl(need('--predictions')) as Prediction[]);
      writeFileSync(need('--out-gym'), jsonl(again.rows));
      writeFileSync(need('--out-tasks'), jsonl(again.tasks));
      console.log(again.rows.length);
    } else if (argv[0] === 'final') {
      const files = argv.slice(1).filter((a, i, all) => !a.startsWith('--') && !['--out', '--attempts-out'].includes(all[i - 1] ?? ''));
      const attempts = files.flatMap(f => readJsonl(f) as Prediction[]);
      writeFileSync(need('--out'), jsonl(finalPredictions(attempts)));
      writeFileSync(need('--attempts-out'), jsonl(attempts));
    } else if (argv[0] === 'refusals') {
      console.log(budgetRefusals(need('--request-log')));
    } else {
      const raw = need('--raw');
      const materialized = raw.replace(/\.jsonl$/, '_materialized_inputs.jsonl');
      const variant = need('--variant');
      if (variant !== 'matched' && variant !== 'as-shipped') throw new TaskSelectRefusal('--variant must be matched or as-shipped');
      const predictions = gymRolloutsToPredictions(readJsonl(raw), existsSync(materialized) ? readJsonl(materialized) : null, readJsonl(need('--tasks')) as OsqlTask[], {
        arm: need('--arm') as 'C1' | 'AO', model: need('--model'), evidenceCondition: need('--evidence-condition') as EvidenceCondition, variant, attempt: Number(flag('--attempt') ?? 1), allDispatched: true,
      });
      writeFileSync(need('--out'), jsonl(predictions));
      console.log(`ao-predictions: ${predictions.length} predictions, ${predictions.filter(p => p.outcome === 'answered').length} answered`);
    }
  } catch (error) {
    if (!(error instanceof TaskJoinRefusal) && !(error instanceof TaskSelectRefusal)) throw error;
    console.error(error.message);
    process.exit(2);
  }
}
