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
 * question text. A row that matches no task, or more than one, refuses the whole conversion (OSQL_TASK_JOIN) rather
 * than guessing. Token counts come from the AO arm's agent_* fields (model_routing.py captured_usage) or the control
 * arm's Responses usage; dollars stay null here, because the proxy's request log is the cost record.
 *
 * CLI:
 *   bun eval/runner/ontology-sql/ao-predictions.ts --raw <rollouts.jsonl> --tasks <OsqlTask jsonl> --arm C1|AO \
 *     --model <model> --evidence-condition with-evidence|no-evidence [--attempt 1] --out <predictions.jsonl>
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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

export interface ConvertOptions { arm: Extract<ArmId, 'C1' | 'AO'>; model: string; evidenceCondition: EvidenceCondition; attempt?: number }

/** One Prediction per dispatched question. `dispatched` is the materialized inputs file's rows; null when Gym wrote none. */
export function gymRolloutsToPredictions(rows: Record<string, any>[], dispatched: Record<string, any>[] | null, tasks: OsqlTask[], options: ConvertOptions): Prediction[] {
  const byKey = new Map<string, OsqlTask[]>();
  for (const t of tasks) byKey.set(key(t.db_id, t.question), [...(byKey.get(key(t.db_id, t.question)) ?? []), t]);
  const problems: string[] = [];
  const taskOf = (row: Record<string, any>) => {
    const found = byKey.get(key(row.db_id, row.question)) ?? [];
    if (found.length !== 1) { problems.push(`${row.task_id ?? row.id}: ${found.length} tasks have db_id ${row.db_id} and this question`); return null; }
    return found[0];
  };
  const base = (task: OsqlTask): Omit<Prediction, 'sql' | 'outcome'> => ({
    task_id: task.id, dataset: task.dataset, arm: options.arm, model: options.model, evidence_condition: options.evidenceCondition,
    attempt: options.attempt ?? 1, tool_calls: 0, sql_runs: 0, usage: { input_tokens: 0, output_tokens: 0, usd: null },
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
  if (problems.length) throw new TaskJoinRefusal(problems);
  return out;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const need = (name: string) => flag(name) ?? (console.error(`ao-predictions: ${name} is required`), process.exit(2));
  const raw = need('--raw');
  const materialized = raw.replace(/\.jsonl$/, '_materialized_inputs.jsonl');
  try {
    const predictions = gymRolloutsToPredictions(readJsonl(raw), existsSync(materialized) ? readJsonl(materialized) : null, readJsonl(need('--tasks')) as OsqlTask[], {
      arm: need('--arm') as 'C1' | 'AO', model: need('--model'), evidenceCondition: need('--evidence-condition') as EvidenceCondition, attempt: Number(flag('--attempt') ?? 1),
    });
    writeFileSync(need('--out'), predictions.map(p => JSON.stringify(p)).join('\n') + '\n');
    console.log(`ao-predictions: ${predictions.length} predictions, ${predictions.filter(p => p.outcome === 'answered').length} answered`);
  } catch (error) {
    if (!(error instanceof TaskJoinRefusal)) throw error;
    console.error(error.message);
    process.exit(2);
  }
}
