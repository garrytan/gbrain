/**
 * Shared types for the ontology-sql category (docs/benchmarks/2026-11-29-ontology-sql-preregistration.md).
 *
 * One task is one natural-language question over one database, with a gold SQL query. Every arm writes one
 * Prediction per task and model; score.py turns predictions into ScoredRows with NVIDIA's exec_match rule, and
 * stats.ts reads ScoredRows. Failures are typed so that a transport or harness failure is never scored as a wrong
 * answer (plan F7): those are retried once and, when they persist, drop the question for every arm.
 */

export type DatasetId = 'wwi' | 'bird-minidev' | 'fdabench-lite' | 'beaver-dw' | 'ci-slice';
export type Dialect = 'sqlite' | 'postgres' | 'mysql';

/** C1 NVIDIA one-shot control, C2 agent control, AO Auto-Ontology, GB gbrain without schema, GBPLUS C2's prompt plus gbrain. */
export type ArmId = 'C1' | 'C2' | 'AO' | 'GB' | 'GBPLUS';
export const ARMS: readonly ArmId[] = ['C1', 'C2', 'AO', 'GB', 'GBPLUS'];

/** The SQL lane's evidence condition: as the dataset ships it, or BIRD with its evidence field removed (secondary run). */
export type EvidenceCondition = 'with-evidence' | 'no-evidence';

export interface OsqlTask {
  /** Stable id, unique within the dataset, for example `wwi-q07` or `bird-minidev-1234`. */
  id: string;
  dataset: DatasetId;
  db_id: string;
  question: string;
  /** BIRD's evidence or BEAVER's domain knowledge; null where the dataset has none. */
  evidence: string | null;
  gold_sql: string;
  dialect: Dialect;
  /** WWI only: the gold query is a near copy of a saved analysis (q18, q25, q29-q35, q39, q40). */
  leaked?: boolean;
  difficulty?: string;
}

export interface SavedAnalysis {
  name: string;
  description: string;
  sql: string;
}

export interface TableDescription {
  description?: string;
  columns: Record<string, string>;
}

export interface OsqlDatabase {
  db_id: string;
  dialect: Dialect;
  /** SQLite: an absolute file path. Postgres and MySQL: a connection URL for the read-only role. */
  dsn: string;
  /** CREATE TABLE statements as the dataset ships them, the text every arm's schema dump is built from. */
  schema_ddl: string;
  /** The dataset's own column and table descriptions (BIRD database_description, WWI docs); empty when none. */
  descriptions: Record<string, TableDescription>;
  /** The dataset's saved analyses (WWI custom_analyses.json); empty when none. */
  analyses: SavedAnalysis[];
}

/**
 * How a unit ended. Only `answered` and `no_output` are scored as model outcomes (a no-output unit is a miss).
 * `model_refusal` is a provider safety stop, scored as a miss and reported on its own (R38, R95).
 * `transport_error` and `harness_error` are never scored: retried once, then the question drops for every arm.
 * `budget_refused` pauses the run at the cell boundary (crew rule: a ledger cap never ends a test incomplete).
 */
export type UnitOutcome = 'answered' | 'no_output' | 'model_refusal' | 'transport_error' | 'harness_error' | 'budget_refused';

export interface Prediction {
  task_id: string;
  dataset: DatasetId;
  arm: ArmId;
  model: string;
  evidence_condition: EvidenceCondition;
  sql: string | null;
  outcome: UnitOutcome;
  error?: string;
  /** For transport errors: true only when the failure is proven to have happened before any byte was sent. */
  proven_pre_send?: boolean;
  attempt: number;
  /** Model turns that came back in this attempt; 0 proves no turn was billed (the particle-1 retry rule). */
  model_turns?: number;
  /** AO only: 'as-shipped' is the Opus sensitivity row (NVIDIA's helper models), never in the confirmatory family. Absent means matched. */
  variant?: 'matched' | 'as-shipped';
  tool_calls: number;
  sql_runs: number;
  usage: { input_tokens: number; output_tokens: number; usd: number | null };
  trace_path?: string;
}

export interface ScoredRow extends Prediction {
  /** null when the unit was not scored (transport or harness error, or the gold query failed). */
  correct: boolean | null;
  score_rule: 'bird' | 'beaver';
  gold_failed: boolean;
}
