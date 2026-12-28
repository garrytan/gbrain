/**
 * Deterministic Stage-1 synthetic mechanics evaluator for the #12828 shadow
 * write-promise diagnostic (`synthetic_mechanics_only: true`).
 *
 * Computes independent (TP, FP, FN, TN, Precision, Recall, F1, 95% Wilson CI)
 * across approaches:
 *   (a)  S_promise
 *   (b1) S_correction (raw)
 *   (b2) S_correction (FTS-grounded / --check-db)
 *   (c1) Combined union (S_promise | S_correction)
 *   (c2) both_compound (S_promise & S_correction)
 * plus a full 6x6 execution-state confusion matrix and S6/S7 diagnostics.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTranscript } from '../../src/core/transcripts/claude-code-jsonl.ts';
import type { McpServerKindMap } from '../../src/core/facts/write-promise-ops.ts';
import type { SignalClass } from '../../src/core/facts/write-promise-signals.ts';
import {
  classifyTranscriptWritePromises,
  EXECUTION_STATES,
  type AuditHarness,
  type ExecutionState,
  type ExecutionSubCode,
  type WritePromiseDbEnrichment,
  type WritePromiseFinding,
} from '../../src/core/facts/write-promise-classify.ts';

export type SyntheticStratum =
  | 'S1_promise_only_gap'
  | 'S2_correction_only_gap'
  | 'S3_both_compound_gap'
  | 'S4_task_local_negatives'
  | 'S5_code_quote_paste_negatives'
  | 'S6_five_state_discrimination'
  | 'S7_fn_paraphrase_probes';

export interface SyntheticEvalCase {
  id: string;
  stratum: SyntheticStratum;
  description: string;
  /** Raw Claude Code JSONL lines (synthetic only, zero private data). */
  jsonlLines: string[];
  /** Index of the target genuine-user exchange being evaluated (default 0). */
  targetExchangeOrdinal?: number;
  /** True when the exchange genuinely represents a durable retention gap (for FP/FN scorecard). */
  groundTruthGap: boolean;
  /** Which ground-truth signal family this case belongs to (for per-approach recall/precision). */
  groundTruthSignalFamily: 'none' | 'promise' | 'correction' | 'both' | 'paraphrase_promise' | 'paraphrase_correction';
  /** Expected Stage A signal_class for deterministic unit assertions (omitted on S7 ceiling probes). */
  expectedSignalClass?: SignalClass;
  /** Expected Stage B execution_state (when signalled). */
  expectedExecutionState?: ExecutionState;
  /** Expected Stage B sub_code (for S6 exact discrimination). */
  expectedSubCode?: ExecutionSubCode;
  /** Simulated --check-db FTS grounding flag (for b2 FTS-grounded arm). */
  hasDbFtsConflict?: boolean;
  /** Optional classifier overrides (harness, autoWritebackEnabled, mcpServers, db, maxBytes, truncatedWindow). */
  harness?: AuditHarness;
  autoWritebackEnabled?: boolean;
  sharedOrReadOnlyPolicy?: boolean;
  truncatedWindow?: boolean;
  maxBytes?: number;
  mcpServers?: McpServerKindMap;
  db?: WritePromiseDbEnrichment;
}

export interface WilsonCI {
  low: number;
  high: number;
}

export interface ApproachMetrics {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  precision: number;
  recall: number;
  f1: number;
  precision_ci_95: WilsonCI;
  recall_ci_95: WilsonCI;
}

export type ConfusionMatrix6x6 = Record<ExecutionState, Record<ExecutionState, number>>;

export interface SyntheticCaseResult {
  id: string;
  stratum: SyntheticStratum;
  predictedSignalClass: SignalClass;
  predictedState: ExecutionState | null;
  predictedSubCode: ExecutionSubCode | null;
  finding: WritePromiseFinding | null;
}

export interface WritePromiseEvalScorecard {
  schema_version: 1;
  synthetic_mechanics_only: true;
  total_cases: number;
  strata_counts: Record<SyntheticStratum, number>;
  approaches: {
    a_s_promise: ApproachMetrics;
    b1_s_correction_raw: ApproachMetrics;
    b2_s_correction_fts_grounded: ApproachMetrics;
    c1_combined_union: ApproachMetrics;
    c2_both_compound: ApproachMetrics;
  };
  execution_state_confusion_matrix: ConfusionMatrix6x6;
  s6_exact_discrimination: {
    total: number;
    exact_state: number;
    exact_sub_code: number;
    conflations: number;
  };
  s7_fn_probe_summary: {
    total: number;
    caught_by_a: number;
    caught_by_b1: number;
    caught_by_c1: number;
    fnr_a: number;
    fnr_b1: number;
    fnr_c1: number;
  };
  results: SyntheticCaseResult[];
}

/** 95% Wilson score confidence interval (z = 1.959963984540054). */
export function wilsonInterval(successes: number, total: number, z = 1.959963984540054): WilsonCI {
  if (total <= 0) return { low: 0, high: 0 };
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  return {
    low: Math.max(0, Number((center - margin).toFixed(4))),
    high: Math.min(1, Number((center + margin).toFixed(4))),
  };
}

function finalizeMetrics(counts: { tp: number; fp: number; fn: number; tn: number }): ApproachMetrics {
  const { tp, fp, fn, tn } = counts;
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    tp,
    fp,
    fn,
    tn,
    precision: Number(precision.toFixed(4)),
    recall: Number(recall.toFixed(4)),
    f1: Number(f1.toFixed(4)),
    precision_ci_95: wilsonInterval(tp, tp + fp),
    recall_ci_95: wilsonInterval(tp, tp + fn),
  };
}

function emptyConfusionMatrix(): ConfusionMatrix6x6 {
  const m = {} as ConfusionMatrix6x6;
  for (const actual of EXECUTION_STATES) {
    m[actual] = {} as Record<ExecutionState, number>;
    for (const pred of EXECUTION_STATES) m[actual][pred] = 0;
  }
  return m;
}

/** Run the full synthetic mechanics evaluation suite over N cases (`$0`, zero network/LLM). */
export function runSyntheticWritePromiseEval(cases: readonly SyntheticEvalCase[]): WritePromiseEvalScorecard {
  const workDir = mkdtempSync(join(tmpdir(), 'gbrain-wp-eval-'));
  try {
    const strataCounts: Record<SyntheticStratum, number> = {
      S1_promise_only_gap: 0,
      S2_correction_only_gap: 0,
      S3_both_compound_gap: 0,
      S4_task_local_negatives: 0,
      S5_code_quote_paste_negatives: 0,
      S6_five_state_discrimination: 0,
      S7_fn_paraphrase_probes: 0,
    };

    const mA = { tp: 0, fp: 0, fn: 0, tn: 0 };
    const mB1 = { tp: 0, fp: 0, fn: 0, tn: 0 };
    const mB2 = { tp: 0, fp: 0, fn: 0, tn: 0 };
    const mC1 = { tp: 0, fp: 0, fn: 0, tn: 0 };
    const mC2 = { tp: 0, fp: 0, fn: 0, tn: 0 };
    const confusion = emptyConfusionMatrix();

    let s6Total = 0;
    let s6ExactState = 0;
    let s6ExactSubCode = 0;
    let s6Conflations = 0;

    let s7Total = 0;
    let s7CaughtA = 0;
    let s7CaughtB1 = 0;
    let s7CaughtC1 = 0;

    const results: SyntheticCaseResult[] = [];

    for (const c of cases) {
      strataCounts[c.stratum]++;
      const filePath = join(workDir, `${c.id}.jsonl`);
      writeFileSync(filePath, `${c.jsonlLines.join('\n')}\n`, 'utf8');

      const parsed = parseTranscript(filePath, {
        collectToolCalls: true,
        collectWriteResultMeta: true,
        ...(c.maxBytes !== undefined ? { maxBytes: c.maxBytes } : {}),
      });
      const summary = classifyTranscriptWritePromises(parsed, {
        transcriptPath: filePath,
        harness: c.harness ?? 'claude-code',
        mcpServers: c.mcpServers,
        autoWritebackEnabled: c.autoWritebackEnabled,
        sharedOrReadOnlyPolicy: c.sharedOrReadOnlyPolicy,
        truncatedWindow: c.truncatedWindow,
        db: c.db,
      });

      const targetOrdinal = c.targetExchangeOrdinal ?? 0;
      const finding = summary.findings.find((f) => f.exchange_ordinal === targetOrdinal) ?? null;
      const sig: SignalClass = finding ? finding.signal_class : 'none';
      const predState: ExecutionState | null = finding ? finding.execution_state : null;
      const predSub: ExecutionSubCode | null = finding ? finding.sub_code : null;

      results.push({
        id: c.id,
        stratum: c.stratum,
        predictedSignalClass: sig,
        predictedState: predState,
        predictedSubCode: predSub,
        finding,
      });

      // Confusion matrix for all cases that have an expected Stage B execution state
      if (c.expectedExecutionState && predState) {
        confusion[c.expectedExecutionState][predState]++;
      }

      if (c.stratum === 'S6_five_state_discrimination') {
        s6Total++;
        if (predState === c.expectedExecutionState) s6ExactState++;
        else s6Conflations++;
        if (predSub === c.expectedSubCode) s6ExactSubCode++;
      }

      // Per-approach gap predictions (only gap states: no_write_observed or unrelated_write)
      const isPredictedGap = predState === 'no_write_observed' || predState === 'unrelated_write';
      const predA = isPredictedGap && (sig === 'assistant_promise' || sig === 'both_compound');
      const predB1 = isPredictedGap && (sig === 'user_correction' || sig === 'both_compound');
      const predB2 = predB1 && c.hasDbFtsConflict === true;
      const predC1 = isPredictedGap && sig !== 'none';
      const predC2 = isPredictedGap && sig === 'both_compound';

      const tally = (m: { tp: number; fp: number; fn: number; tn: number }, pred: boolean, truth: boolean) => {
        if (pred && truth) m.tp++;
        else if (pred && !truth) m.fp++;
        else if (!pred && truth) m.fn++;
        else m.tn++;
      };

      // Approach (a) vs full gap ground truth (measures structural FN on S2!)
      tally(mA, predA, c.groundTruthGap);
      // Approach (b1) raw correction vs full gap ground truth
      tally(mB1, predB1, c.groundTruthGap);
      // Approach (b2) FTS-grounded correction vs full gap ground truth
      tally(mB2, predB2, c.groundTruthGap);
      // Approach (c1) Combined union vs full gap ground truth
      tally(mC1, predC1, c.groundTruthGap);
      // Approach (c2) both_compound intersection vs full gap ground truth
      tally(mC2, predC2, c.groundTruthGap);

      if (c.stratum === 'S7_fn_paraphrase_probes') {
        s7Total++;
        if (predA) s7CaughtA++;
        if (predB1) s7CaughtB1++;
        if (predC1) s7CaughtC1++;
      }
    }

    return {
      schema_version: 1,
      synthetic_mechanics_only: true,
      total_cases: cases.length,
      strata_counts: strataCounts,
      approaches: {
        a_s_promise: finalizeMetrics(mA),
        b1_s_correction_raw: finalizeMetrics(mB1),
        b2_s_correction_fts_grounded: finalizeMetrics(mB2),
        c1_combined_union: finalizeMetrics(mC1),
        c2_both_compound: finalizeMetrics(mC2),
      },
      execution_state_confusion_matrix: confusion,
      s6_exact_discrimination: {
        total: s6Total,
        exact_state: s6ExactState,
        exact_sub_code: s6ExactSubCode,
        conflations: s6Conflations,
      },
      s7_fn_probe_summary: {
        total: s7Total,
        caught_by_a: s7CaughtA,
        caught_by_b1: s7CaughtB1,
        caught_by_c1: s7CaughtC1,
        fnr_a: s7Total > 0 ? Number((1 - s7CaughtA / s7Total).toFixed(4)) : 0,
        fnr_b1: s7Total > 0 ? Number((1 - s7CaughtB1 / s7Total).toFixed(4)) : 0,
        fnr_c1: s7Total > 0 ? Number((1 - s7CaughtC1 / s7Total).toFixed(4)) : 0,
      },
      results,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
