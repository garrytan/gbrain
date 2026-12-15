/**
 * emit.ts — JSONL emission for the LongMemEval harness: the per-row emitter
 * (stdout or file; truncate or append) and the resume-safe `by_type_summary`
 * writer. Peeled from src/commands/eval-longmemeval.ts.
 *
 * INVARIANT: the summary is the FINAL line of the output and there is at most
 * one — any prior `kind:"by_type_summary"` line is removed before the new one
 * is appended, so a resume never stacks summaries. Its `_meta.metric_glossary`
 * is the ONE glossary block per response ([CDX-25]) and names exactly the
 * metrics the summary carries (recall_all@k, recall_any@k, and qa_accuracy
 * when the judged lane ran).
 *
 * INVARIANT: a CR inside an emitted line is corrupt input, never a silent
 * line break — both writers throw instead of splitting a JSONL record.
 */

import { closeSync, existsSync, openSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { buildMetricGlossaryMeta } from '../../core/eval/metric-glossary.ts';
import type { SearchMode } from '../../core/search/mode.ts';
import type { ByTypeSummaryV2, MemScoreSummary, RecallBucket } from './metrics.ts';
import type { QaAccuracyBlock } from './qa-accuracy.ts';
import { redactSecrets } from './run-config.ts';

export interface JsonlEmitter {
  emit(obj: object): void;
  close(): void;
}

/**
 * `outputPath` undefined → stdout (stays open). Append mode is used by
 * --resume-from when the output path IS the resume file (truncating would
 * erase the already-answered, paid rows): every new / judged / retried row is
 * appended as it lands and the file is compacted to one row per question_id
 * at run end (`compactJsonlByQuestionId`). A resume into a DIFFERENT output
 * path is a fresh file, so truncate mode is safe there.
 */
export function makeEmitter(outputPath?: string, append: boolean = false): JsonlEmitter {
  if (!outputPath) {
    return {
      emit(obj) {
        const json = JSON.stringify(obj);
        if (json.includes('\r')) throw new Error('CRLF in JSONL emit (corrupt input)');
        process.stdout.write(Buffer.from(json + '\n', 'utf8'));
      },
      close() { /* stdout stays open */ },
    };
  }
  const fd = openSync(outputPath, append ? 'a' : 'w');
  let closed = false;
  return {
    emit(obj) {
      const json = JSON.stringify(obj);
      if (json.includes('\r')) throw new Error('CRLF in JSONL emit (corrupt input)');
      writeSync(fd, Buffer.from(json + '\n', 'utf8'));
    },
    close() {
      if (closed) return;
      closed = true;
      closeSync(fd);
    },
  };
}

/**
 * Compact an appended resume file to ONE row per question_id (the LAST
 * occurrence wins — a judged backfill row or a retry supersedes the row it
 * duplicates), dropping summary lines (the caller re-emits the summary).
 * Order is the first-seen order of question ids. Written atomically
 * (`<path>.compact.tmp` + rename) so a kill mid-compaction leaves the
 * appended file intact. Returns the row counts for the run log.
 */
export function compactJsonlByQuestionId(outputPath: string): { rows: number; superseded: number; summaries_dropped: number } {
  if (!existsSync(outputPath)) return { rows: 0, superseded: 0, summaries_dropped: 0 };
  const order: string[] = [];
  const latest = new Map<string, string>();
  let superseded = 0;
  let summaries = 0;
  const passthrough: string[] = [];
  for (const line of readFileSync(outputPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let row: { question_id?: unknown; kind?: unknown } | null = null;
    try {
      row = JSON.parse(line);
    } catch {
      continue; // corrupt tail (SIGKILL) — dropped, the resume loader never trusted it either
    }
    if (row && typeof row === 'object' && row.kind === 'by_type_summary') { summaries++; continue; }
    if (row && typeof row === 'object' && typeof row.question_id === 'string') {
      if (latest.has(row.question_id)) superseded++;
      else order.push(row.question_id);
      latest.set(row.question_id, line);
      continue;
    }
    passthrough.push(line);
  }
  const target = existsSync(outputPath) ? realpathSync(outputPath) : outputPath;
  const out = [...passthrough, ...order.map((id) => latest.get(id)!)];
  const tmp = `${target}.compact.tmp`;
  writeFileSync(tmp, out.length > 0 ? out.join('\n') + '\n' : '', 'utf8');
  renameSync(tmp, target);
  return { rows: order.length, superseded, summaries_dropped: summaries };
}

/**
 * Emit the by_type_summary as the final line (replacing any prior summary
 * line) with its glossary block. The file rewrite is atomic
 * (`<path>.summary.tmp` + rename, like `compactJsonlByQuestionId`): a kill
 * mid-write leaves the paid rows intact instead of a truncated file.
 */
export function emitByTypeSummary(outputPath: string | undefined, summary: ByTypeSummaryV2): void {
  const keys = [
    `recall_all@${summary.k}`,
    `recall_any@${summary.k}`,
    ...(summary.qa_accuracy ? ['qa_accuracy'] : []),
    ...(summary.memscore ? ['memscore', 'search_latency_ms', 'retrieved_context_tokens', 'reader_input_tokens'] : []),
  ];
  const withMeta = { ...summary, _meta: { metric_glossary: buildMetricGlossaryMeta(keys) } };
  const json = JSON.stringify(withMeta);
  if (json.includes('\r')) throw new Error('CRLF in by_type_summary emit (corrupt input)');
  if (!outputPath) {
    process.stdout.write(Buffer.from(json + '\n', 'utf8'));
    return;
  }
  let existing = '';
  if (existsSync(outputPath)) existing = readFileSync(outputPath, 'utf8');
  const kept: string[] = [];
  for (const line of existing.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object' && (row as { kind?: unknown }).kind === 'by_type_summary') continue;
    } catch {
      // Corrupt line — keep as-is; the resume loader has its own skip logic.
    }
    kept.push(line);
  }
  kept.push(json);
  const target = existsSync(outputPath) ? realpathSync(outputPath) : outputPath;
  const tmp = `${target}.summary.tmp`;
  writeFileSync(tmp, kept.join('\n') + '\n', 'utf8');
  renameSync(tmp, target);
}

/**
 * True when two paths refer to the same underlying file (handles relative vs
 * absolute spellings, symlinks, hardlinks via dev/ino, and symlinked parents).
 */
export function sameOutputFile(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const ra = resolve(a);
  const rb = resolve(b);
  if (ra === rb) return true;
  try {
    if (existsSync(ra) && existsSync(rb)) {
      const sa = statSync(ra);
      const sb = statSync(rb);
      if (sa.dev === sb.dev && sa.ino === sb.ino && sa.ino !== 0) return true;
      if (realpathSync(ra) === realpathSync(rb)) return true;
    }
    const da = dirname(ra);
    const db = dirname(rb);
    if (existsSync(da) && existsSync(db)) {
      if (join(realpathSync(da), basename(ra)) === join(realpathSync(db), basename(rb))) return true;
    }
  } catch (err: unknown) {
    // silent-read-ok: missing or inaccessible stat/realpath target simply cannot match an existing file
    const code = (err as { code?: unknown })?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'EPERM' && code !== 'ELOOP') throw err;
  }
  return false;
}

/** Atomically copy prior question rows (excluding summaries) into a fresh output file for cross-file resumes. */
export function copyPriorQuestionRows(outputPath: string, rows: ReadonlyArray<Record<string, unknown>>): void {
  const lines: string[] = [];
  for (const row of rows) {
    if (row.kind === 'by_type_summary' || typeof row.question_id !== 'string') continue;
    const json = JSON.stringify(row);
    if (json.includes('\r')) throw new Error('CRLF in JSONL emit (corrupt input)');
    lines.push(json);
  }
  const target = existsSync(outputPath) ? realpathSync(outputPath) : outputPath;
  const tmp = `${target}.copy.tmp`;
  writeFileSync(tmp, lines.length > 0 ? lines.join('\n') + '\n' : '', 'utf8');
  renameSync(tmp, target);
}

/** Format the per-question-type recall_all@k / recall_any@k stderr breakdown. */
export function formatRecallBucketsStderr(buckets: Record<string, RecallBucket>, topK: number, excludedAbstention: number): string {
  if (Object.keys(buckets).length === 0) return '';
  const lines = [`[longmemeval] recall_all@${topK} / recall_any@${topK} by question_type:`];
  for (const [t, v] of Object.entries(buckets).sort()) {
    const pa = v.total === 0 ? 0 : (v.all_hit / v.total) * 100;
    const pn = v.total === 0 ? 0 : (v.any_hit / v.total) * 100;
    lines.push(`  ${t}: all ${v.all_hit}/${v.total} (${pa.toFixed(1)}%), any ${v.any_hit}/${v.total} (${pn.toFixed(1)}%)`);
  }
  if (excludedAbstention > 0) lines.push(`  (excluded ${excludedAbstention} abstention question(s); --include-abstention counts them)`);
  return lines.join('\n') + '\n';
}

/** Format the single-line qa_accuracy stderr report. */
export function formatQaAccuracyStderr(qa: QaAccuracyBlock): string {
  const pct = (x: number | null): string => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
  const ci = qa.ci95_bootstrap;
  const incomplete = qa.unknown_hold_usd || qa.run_unknown_hold_usd || qa.cost_incomplete
    ? `; spend incomplete (unknown holds: this run $${(qa.run_unknown_hold_usd ?? 0).toFixed(4)}, all rows $${(qa.unknown_hold_usd ?? 0).toFixed(4)})`
    : '';
  return (
    `[longmemeval] qa_accuracy: headline ${pct(qa.accuracy_headline)} (${qa.correct}/${qa.total_questions}; ` +
    `judge_errors ${qa.judge_errors}, skipped_budget ${qa.skipped_budget}, reader_errors ${qa.reader_errors}), ` +
    `excluding errors ${pct(qa.accuracy_excluding_errors)} (${qa.correct}/${qa.judged}), ` +
    `non-abstention ${pct(qa.accuracy_470)} (n=${qa.non_abstention_total}), abstention ${qa.abstention.correct}/${qa.abstention.total}; ` +
    `ci95 [${pct(ci.lower)}, ${pct(ci.upper)}] (${ci.label}); judge ${qa.judge_model} v=${qa.judge_prompt_version}; ` +
    `spend est ${qa.est_cost_usd === null ? 'unpriced' : `$${qa.est_cost_usd.toFixed(4)}`}, ` +
    `this run $${(qa.run_cost_usd ?? 0).toFixed(4)}, all rows $${qa.actual_cost_usd.toFixed(4)}${incomplete}\n`
  );
}

/** Build the schema-v3 EvalRunRecord payload for `gbrain eval longmemeval --record`. */
export function buildLongMemEvalRunRecord(input: {
  commit: string;
  mode: SearchMode;
  limit?: number;
  runConfig: Record<string, unknown>;
  questionsRun: number;
  outputPath?: string;
  summary?: ByTypeSummaryV2;
  memscore: MemScoreSummary;
  qa?: QaAccuracyBlock;
  exitCode: number;
  runStart: number;
  errorMessages: readonly string[];
}): {
  schema_version: 3;
  run_id: string;
  ran_at: string;
  suite: 'longmemeval';
  mode: SearchMode;
  commit: string;
  seed: number;
  limit?: number;
  params: Record<string, unknown>;
  status: 'completed' | 'failed';
  duration_ms: number;
  error?: string;
} {
  const { commit, mode, limit, runConfig, questionsRun, outputPath, summary, memscore, qa, exitCode, runStart, errorMessages } = input;
  return {
    schema_version: 3,
    run_id: `${commit}-longmemeval-${mode}-${Date.now().toString(36)}`,
    ran_at: new Date().toISOString(),
    suite: 'longmemeval',
    mode,
    commit,
    seed: 0,
    ...(limit !== undefined ? { limit } : {}),
    params: {
      ...runConfig,
      questions_run: questionsRun,
      output: outputPath ?? null,
      aggregate: summary?.aggregate ?? null,
      mean_distinct_sessions: summary?.mean_distinct_sessions ?? null,
      memscore,
      qa_accuracy: qa
        ? {
            accuracy_headline: qa.accuracy_headline, accuracy_excluding_errors: qa.accuracy_excluding_errors,
            judged: qa.judged, correct: qa.correct, judge_errors: qa.judge_errors, skipped_budget: qa.skipped_budget,
            judge_model: qa.judge_model, judge_config_hash: qa.judge_config_hash, complete: qa.complete,
            ...(qa.unknown_attempts ? { unknown_attempts: qa.unknown_attempts } : {}),
            ...(qa.unknown_hold_usd ? { unknown_hold_usd: qa.unknown_hold_usd } : {}),
            ...(qa.run_unknown_attempts ? { run_unknown_attempts: qa.run_unknown_attempts } : {}),
            ...(qa.run_unknown_hold_usd ? { run_unknown_hold_usd: qa.run_unknown_hold_usd } : {}),
            ...(qa.cost_incomplete ? { cost_incomplete: true } : {}),
          }
        : null,
    },
    status: exitCode === 0 ? 'completed' : 'failed',
    duration_ms: Date.now() - runStart,
    ...(errorMessages.length > 0 || exitCode !== 0
      ? { error: redactSecrets([...(exitCode !== 0 ? [`exit ${exitCode}`] : []), ...errorMessages].join(' | ')) }
      : {}),
  };
}
