/**
 * R139 Stage-0 mechanical smoke for the 40-turn BEAM-10M gbrain-agent cell (A1 / GST-4551).
 *
 * Runs `s2b-ingest.gbrain-defaults.bn10-agent` (in-process GbrainAgentSystem with GBRAIN_F6=1, query facts block,
 * search, get_page and recall on gbrain v0.60.793.0) beside `s2b-ingest.baseline-file-agent.baseline` on public
 * BEAM-1M dev conversation `1m-16` (`S2b-ingest`) behind a single authenticated MeteringProxy + window-bound
 * BudgetRun SQLite ledger capped strictly under $25, then checks R139's mechanical gates:
 *   1. Total metered spend from the SQLite ledger < $25 (R139 Stage-0 ceiling; fail-closed if ledger missing)
 *   2. Unforced gbrain tool activation >= 50% overall and per reader (counting successful gbrain tool calls)
 *   3. Baseline headroom < 75% (`baseline-file-agent` gating accuracy on the same slice)
 *   4. Clean F6 build (`f6_build.ok === true` with `facts_inserted > 0`)
 *   5. Complete receipts (`run_status === 'complete'`, zero stopped cells, zero corrupt NDJSON, per-reader coverage)
 *
 * Usage:
 *   bun eval/runner/bn10/stage0-smoke.ts plan   [--readers <csv>] [--limit <N>] [--cap-usd <N>] [--out <dir>] [--json]
 *   bun eval/runner/bn10/stage0-smoke.ts run    --out <dir> --keyless [--readers <csv>] [--limit <N>] [--cap-usd <N>] [--gbrain <spec>] [--json]
 *   bun eval/runner/bn10/stage0-smoke.ts run    --out <dir> --paid --paid-window <unit> --window-cap-usd <N> --cap-usd <N> [--readers <csv>] [--limit <N>] [--gbrain <spec>] [--json]
 *   bun eval/runner/bn10/stage0-smoke.ts report --out <dir> [--json]
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { BudgetRun, closeRun, initLedger, ledgerStatus } from '../budget-ledger.ts';
import { decideError } from '../decisions/errors.ts';
import { gbrainSpecFrom, productIdentityFor, resolveGbrainUnderTest } from '../gbrain-under-test.ts';
import { fetchDataset, type Corpus, type MemoryQuestion } from '../memory-qa/corpus.ts';
import type { AnswerRecord, JudgmentRecord } from '../memory-qa/records.ts';
import { DEFAULT_ROUTE_CAPS, keylessKeys, keylessUpstream, MeteringProxy } from '../metering-proxy.ts';
import { requireRs1Window } from '../paid-arm.ts';
import { runCell } from '../q1/cell.ts';
import { BN10_AGENT_JUDGES, BN10_AGENT_READERS, BN10_AGENT_STAGE0_CAP_USD, loadBN10Manifest, NEON, OPUS, PARTICLE, SOL } from '../q1/cells/bn10.ts';
import { ALL_SETS, BN10_AGENT_ASSUMPTIONS, estimateCell, PER_READER_JUDGE_SETTINGS, pinnedJudgeRouteCaps, type ArmDefinition, type CellDefinition } from '../q1/cells/definitions.ts';
import { DEFAULT_ROUTE_CLASSES } from '../shootout-cell.ts';
import { GBRAIN_AGENT_F6_TOOLS } from '../systems/gbrain-agent.ts';

export const STAGE0_SCHEMA = 'gbrain-evals/bn10-agent-stage0/v1';
export const STAGE0_META_FILE = 'stage0-meta.json';
export const STAGE0_WINDOW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const STAGE0_MAX_CAP_USD = 24.99;
export const STAGE0_MIN_TOOL_ACTIVATION = 0.5;
export const STAGE0_MAX_BASELINE_ACCURACY = 0.75;
/** Default Stage-0 frontier reader set: all three frontier models on 6 questions (zero Particle calls, $22 cap). */
export const STAGE0_DEFAULT_READERS = [OPUS, SOL, NEON] as const;
export const STAGE0_DEFAULT_LIMIT = 6;
export const STAGE0_DEFAULT_CAP_USD = 22;

const FRONT = ['bun', 'eval/runner/bn10/stage0-smoke.ts'];
const REPO_ROOT = resolve(import.meta.dir, '../../..');
const PIN_PAGE_RE = /^This repository installs gbrain v(\d+(?:\.\d+)+) \(\[`[0-9a-f]{9}`\]\(https:\/\/github\.com\/garrytan\/gbrain\/tree\/([0-9a-f]{40})\)\)/m;

/** Fail closed if node_modules/gbrain is stale relative to docs/gbrain-under-test.md + package.json before keyless pin alignment. */
export function verifiedInstalledGbrainIdentity(
  id: ReturnType<typeof productIdentityFor>,
  pinPageText = readFileSync(join(REPO_ROOT, 'docs/gbrain-under-test.md'), 'utf8'),
): ReturnType<typeof productIdentityFor> {
  if (id.loaded_git_head) return id;
  const m = PIN_PAGE_RE.exec(pinPageText);
  if (!m) throw new Error('keyless Stage-0 could not parse docs/gbrain-under-test.md pin line to verify installed node_modules/gbrain');
  const [, pinnedVersion, pinnedSha] = m;
  if (!id.declared_sha || id.declared_sha !== pinnedSha || !id.version || id.version !== pinnedVersion) {
    throw new Error(`stale node_modules/gbrain: installed v${id.version ?? 'unknown'} (declared ${id.declared_sha?.slice(0, 9) ?? 'missing'}) does not match pinned v${pinnedVersion} (${pinnedSha!.slice(0, 9)}); run bun install`);
  }
  return id;
}
const GBRAIN_TOOL_SET = new Set<string>(GBRAIN_AGENT_F6_TOOLS);

/** Window-bound SQLite ledger path for paid Stage-0 runs: retries or fresh --out directories for the same granted window share one cumulative cap. */
export function stage0WindowLedgerPath(paidWindow: string, rootDir = join(homedir(), '.cache', 'gbrain-evals', 'stage0-windows')): string {
  if (!STAGE0_WINDOW_ID_RE.test(paidWindow)) {
    throw decideError({
      code: 'PAID_FLAGS_MISSING',
      message: `invalid --paid-window ${JSON.stringify(paidWindow)}; expected /^[A-Za-z0-9][A-Za-z0-9._-]*$/`,
      why: 'paid Stage-0 runs bind their SQLite ledger to the granted window name so retries cannot reset the window cap',
      fix: { next: 'ask_user', user_message: 'pass the exact window id granted by GBEV-3' },
    });
  }
  return join(resolve(rootDir), `${paidWindow}.sqlite`);
}

export interface Stage0PlanOptions {
  readers?: string[];
  limit?: number;
  capUsd?: number;
  out?: string;
  gbrainOnly?: boolean;
}

export interface Stage0Plan {
  schema: typeof STAGE0_SCHEMA;
  gbrain_version: string;
  gbrain_sha: string;
  dataset: { set: string; benchmark: string; split: string; conversations: string[]; total_questions: number; limit: number };
  readers: string[];
  includes_particle: boolean;
  cap_usd: number;
  estimate_usd: number;
  gbrain_estimate_usd: number;
  baseline_estimate_usd: number;
  gbrain_lines: Record<string, number>;
  baseline_lines: Record<string, number>;
  gbrain_cell: CellDefinition;
  baseline_cell: CellDefinition | null;
  gates: { max_spend_usd: number; min_tool_activation: number; max_baseline_accuracy: number };
  run_command: string;
}

interface Stage0Meta {
  schema: typeof STAGE0_SCHEMA;
  keyless: boolean;
  paid_window: string | null;
  run_id?: string | null;
  cap_usd: number;
  window_cap_usd: number | null;
  ledger_path: string;
  expected_readers: string[];
  expected_limit: number;
  gbrain_only: boolean;
}

function round2(n: number): number { return Math.round(n * 100) / 100; }

function subsetCellForReaders(cell: CellDefinition, readers: string[]): CellDefinition {
  const allowed = new Set<string>(BN10_AGENT_READERS);
  const bad = readers.filter(r => !allowed.has(r));
  if (bad.length) {
    throw decideError({
      code: 'SPEC_INVALID',
      message: `unknown bn10-agent Stage-0 reader(s): ${bad.join(', ')}`,
      why: 'Stage-0 readers must come from the bn10-agent reader roster',
      fix: { next: 'run', argv: [...FRONT, 'plan'], user_message: `use readers from ${BN10_AGENT_READERS.join(', ')}` },
    });
  }
  const wanted = new Set(readers);
  const arms: ArmDefinition[] = [];
  for (const a of cell.arms) {
    const kept = a.readers.filter(r => wanted.has(r));
    if (!kept.length) continue;
    const frontier = a.frontier ? {
      ...a.frontier,
      ...(a.frontier.judge_by_reader ? { judge_by_reader: Object.fromEntries(kept.map(r => [r, a.frontier!.judge_by_reader![r]])) } : {}),
      judges: [...new Set(kept.map(r => a.frontier!.judge_by_reader?.[r] ?? a.frontier!.judges[0]))].sort(),
    } : null;
    arms.push({ ...a, readers: kept, frontier });
  }
  if (wanted.has(PARTICLE) && !arms.some(a => a.readers.includes(PARTICLE))) {
    const template = cell.arms[0];
    arms.push({
      ...template,
      id: 'whole-agent-particle',
      cell_id: `${cell.id}.whole-agent-particle`,
      label: `${template.label} (particle-1)`,
      readers: [PARTICLE],
      frontier: {
        judges: [BN10_AGENT_JUDGES[PARTICLE]],
        readers: null,
        sample: null,
        per_reader: true,
        judge_by_reader: { [PARTICLE]: BN10_AGENT_JUDGES[PARTICLE] },
        settings: { ...PER_READER_JUDGE_SETTINGS },
      },
    });
  }
  if (!arms.length) {
    throw decideError({
      code: 'SPEC_INVALID',
      message: `none of ${readers.join(', ')} is a reader of ${cell.id}`,
      why: 'Stage-0 readers must come from the bn10-agent cell definition',
      fix: { next: 'run', argv: [...FRONT, 'plan'], user_message: `use readers from ${BN10_AGENT_READERS.join(', ')}` },
    });
  }
  const base = { ...cell, arms };
  return { ...base, estimate: estimateCell(base) };
}

function scaleEstimateForLimit(est: CellDefinition['estimate'], totalQuestions: number, limit: number): { usd: number; lines: Record<string, number> } {
  const factor = Math.min(1, Math.max(1, limit) / Math.max(1, totalQuestions));
  const fixedKeys = new Set(['ingest', 'ingest_probes', 'extraction', 'fact_embeddings']);
  const lines: Record<string, number> = {};
  for (const [k, v] of Object.entries(est.lines)) lines[k] = round2(fixedKeys.has(k) ? v : v * factor);
  return { usd: round2(Object.values(lines).reduce((s, v) => s + v, 0)), lines };
}

/** Plans the R139 Stage-0 mechanical smoke and validates that the cap and projection stay strictly under $25. */
export function buildStage0Plan(opts: Stage0PlanOptions = {}): Stage0Plan {
  const manifest = loadBN10Manifest();
  const addons = manifest.addon_cells ?? [];
  const rawGbrain = addons.find(c => c.id === 's2b-ingest.gbrain-defaults.bn10-agent');
  const rawBase = addons.find(c => c.id === 's2b-ingest.baseline-file-agent.baseline');
  if (!rawGbrain || !rawBase) {
    throw decideError({ code: 'SPEC_INVALID', message: 'bn10-cells.json is missing s2b-ingest.gbrain-defaults.bn10-agent or s2b-ingest.baseline-file-agent.baseline', why: 'Stage-0 plans directly from the committed BN10 manifest', fix: { next: 'run', argv: ['bun', 'eval/runner/q1/cells/bn10.ts'], user_message: 'regenerate bn10-cells.json' } });
  }
  const readers = opts.readers?.length ? opts.readers : [...STAGE0_DEFAULT_READERS];
  const set = ALL_SETS['S2b-ingest'];
  const limit = opts.limit ?? STAGE0_DEFAULT_LIMIT;
  if (!(Number.isInteger(limit) && limit >= 1 && limit <= set.questions)) {
    throw decideError({ code: 'SPEC_INVALID', message: `--limit must be an integer from 1 to ${set.questions}, got ${limit}`, why: 'S2b-ingest holds 10 stratified BEAM-1M questions on 1m-16', fix: { next: 'run', argv: [...FRONT, 'plan', '--limit', String(STAGE0_DEFAULT_LIMIT)] } });
  }
  const capUsd = opts.capUsd ?? Math.min(STAGE0_DEFAULT_CAP_USD, BN10_AGENT_STAGE0_CAP_USD);
  if (!(Number.isFinite(capUsd) && capUsd > 0 && capUsd <= STAGE0_MAX_CAP_USD)) {
    throw decideError({ code: 'BUDGET_CAP', message: `--cap-usd ${capUsd} violates R139 Stage-0 ceiling (must be > 0 and <= $${STAGE0_MAX_CAP_USD})`, why: 'R139 requires every Stage-0 mechanical smoke to stay strictly under $25', fix: { next: 'run', argv: [...FRONT, 'plan', '--cap-usd', String(STAGE0_DEFAULT_CAP_USD)] } });
  }
  const gbrainCell = subsetCellForReaders(rawGbrain, readers);
  const baselineCell = opts.gbrainOnly ? null : subsetCellForReaders(rawBase, readers);
  const gEst = scaleEstimateForLimit(gbrainCell.estimate, set.questions, limit);
  const bEst = baselineCell ? scaleEstimateForLimit(baselineCell.estimate, set.questions, limit) : { usd: 0, lines: {} };
  const estimateUsd = round2(gEst.usd + bEst.usd);
  if (estimateUsd > capUsd) {
    throw decideError({ code: 'BUDGET_CAP', message: `projected Stage-0 spend ($${estimateUsd}) exceeds --cap-usd ($${capUsd})`, why: 'Stage-0 must fit cleanly inside its <$25 cap with margin', fix: { next: 'run', argv: [...FRONT, 'plan', '--readers', OPUS, '--limit', '10', '--cap-usd', '22'], user_message: 'narrow --readers or --limit so the projection fits under --cap-usd' } });
  }
  const outArg = opts.out ?? 'eval/reports/bn10-agent-stage0';
  const runCommand = [...FRONT, 'run', '--out', outArg, '--paid', '--paid-window', '<GRANTED_WINDOW>', '--window-cap-usd', String(capUsd), '--cap-usd', String(capUsd), '--readers', readers.join(','), '--limit', String(limit), ...(opts.gbrainOnly ? ['--gbrain-only'] : [])].join(' ');
  return {
    schema: STAGE0_SCHEMA,
    gbrain_version: BN10_AGENT_ASSUMPTIONS.gbrain_version,
    gbrain_sha: BN10_AGENT_ASSUMPTIONS.gbrain_sha,
    dataset: { set: set.id, benchmark: set.benchmark, split: set.split, conversations: set.only_conversations ?? [], total_questions: set.questions, limit },
    readers,
    includes_particle: readers.includes(PARTICLE),
    cap_usd: capUsd,
    estimate_usd: estimateUsd,
    gbrain_estimate_usd: gEst.usd,
    baseline_estimate_usd: bEst.usd,
    gbrain_lines: gEst.lines,
    baseline_lines: bEst.lines,
    gbrain_cell: gbrainCell,
    baseline_cell: baselineCell,
    gates: { max_spend_usd: STAGE0_MAX_CAP_USD, min_tool_activation: STAGE0_MIN_TOOL_ACTIVATION, max_baseline_accuracy: STAGE0_MAX_BASELINE_ACCURACY },
    run_command: runCommand,
  };
}

function readNdjsonSafe<T>(path: string): { rows: T[]; corruptLines: number } {
  if (!existsSync(path)) return { rows: [], corruptLines: 0 };
  const rows: T[] = [];
  let corruptLines = 0;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { rows.push(JSON.parse(trimmed) as T); } catch { corruptLines++; }
  }
  return { rows, corruptLines };
}

interface LoadedCells {
  answers: AnswerRecord[];
  judgments: JudgmentRecord[];
  f6Build: Record<string, unknown> | null;
  stopped: string[];
  incompleteReceipts: string[];
  receiptModes: Array<{ cell: string; keyless: boolean | null }>;
  cellDirs: number;
  missingReceipts: number;
  corruptLines: number;
}

function loadCellRecords(rootDir: string): LoadedCells {
  const cellsDir = join(rootDir, 'cells');
  const answers: AnswerRecord[] = [];
  const judgments: JudgmentRecord[] = [];
  const stopped: string[] = [];
  const incompleteReceipts: string[] = [];
  const receiptModes: Array<{ cell: string; keyless: boolean | null }> = [];
  let cellDirs = 0;
  let missingReceipts = 0;
  let corruptLines = 0;
  if (existsSync(cellsDir)) {
    const entries = readdirSync(cellsDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
    for (const d of entries) {
      cellDirs++;
      const a = readNdjsonSafe<AnswerRecord>(join(cellsDir, d, 'answers.ndjson'));
      const j = readNdjsonSafe<JudgmentRecord>(join(cellsDir, d, 'judgments.ndjson'));
      answers.push(...a.rows);
      judgments.push(...j.rows);
      corruptLines += a.corruptLines + j.corruptLines;
      const receiptPath = join(cellsDir, d, 'receipt.json');
      if (existsSync(receiptPath)) {
        try {
          const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as {
            stopped?: string | null;
            run_status?: string;
            upstream?: { keyless?: boolean; paid_window?: string | null };
          };
          if (receipt.stopped) stopped.push(receipt.stopped);
          if (receipt.run_status && receipt.run_status !== 'complete') incompleteReceipts.push(`${d}:${receipt.run_status}`);
          receiptModes.push({ cell: d, keyless: typeof receipt.upstream?.keyless === 'boolean' ? receipt.upstream.keyless : null });
        } catch {
          missingReceipts++;
        }
      } else {
        missingReceipts++;
      }
    }
  }
  let f6Build: Record<string, unknown> | null = null;
  const runsDir = join(rootDir, 'runs');
  if (existsSync(runsDir)) {
    const entries = readdirSync(runsDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
    for (const d of entries) {
      const ev = readNdjsonSafe<{ event?: string; ingest?: { finish?: { f6_build?: Record<string, unknown> } } }>(join(runsDir, d, 'realizations.ndjson'));
      corruptLines += ev.corruptLines;
      for (const e of ev.rows) if (e.event === 'ingested' && e.ingest?.finish?.f6_build) f6Build = e.ingest.finish.f6_build;
    }
  }
  return { answers, judgments, f6Build, stopped, incompleteReceipts, receiptModes, cellDirs, missingReceipts, corruptLines };
}

function accuracyFor(answers: AnswerRecord[], judgments: JudgmentRecord[], view: 'gating' | 'descriptive'): number | null {
  const scoredIds = new Set(answers.filter(a => a.outcome === 'scored').map(a => a.answer_id));
  const rows = judgments.filter(j => scoredIds.has(j.answer_id) && j.outcome === 'scored' && typeof j.score === 'number' && (j.view === view || (view === 'descriptive' && !j.view)));
  if (!rows.length) return null;
  return Math.round((rows.reduce((s, r) => s + (r.score ?? 0), 0) / rows.length) * 10000) / 10000;
}

function scoredGatingJudgmentCount(answers: AnswerRecord[], judgments: JudgmentRecord[]): number {
  const scoredIds = new Set(answers.filter(a => a.outcome === 'scored').map(a => a.answer_id));
  const judgedIds = new Set(
    judgments
      .filter(j => scoredIds.has(j.answer_id) && j.outcome === 'scored' && typeof j.score === 'number' && j.view === 'gating')
      .map(j => j.answer_id),
  );
  return judgedIds.size;
}

/** True when an answer made at least one successful gbrain tool call (calls > failed). */
function hasSucceededGbrainToolCall(a: AnswerRecord): boolean {
  return Object.entries(a.tool_calls ?? {}).some(([name, c]) => GBRAIN_TOOL_SET.has(name) && c.calls > (c.failed ?? 0));
}

export interface Stage0Report {
  schema: typeof STAGE0_SCHEMA;
  keyless: boolean;
  evidence_kind: 'keyless-rehearsal' | 'paid-stage0';
  paid_window: string | null;
  cap_usd: number | null;
  window_cap_usd: number | null;
  spend_usd: number | null;
  reconciled_usd: number | null;
  open_reservations_usd: number | null;
  window_committed_usd: number | null;
  run_committed_usd: number | null;
  gbrain_agent: {
    answers: number;
    scored: number;
    with_gbrain_tool_call: number;
    unforced_tool_activation_rate: number | null;
    tool_activation_note: string;
    tool_calls: Record<string, { calls: number; failed: number }>;
    f6_build: Record<string, unknown> | null;
    stopped: string[];
    gating_accuracy: number | null;
    canonical_accuracy: number | null;
    mean_input_tokens: number | null;
    mean_output_tokens: number | null;
    per_reader: Record<string, { answers: number; scored: number; with_gbrain_tool_call: number; unforced_tool_activation_rate: number | null; gating_accuracy: number | null; canonical_accuracy: number | null }>;
  };
  baseline_file_agent: {
    answers: number;
    scored: number;
    stopped: string[];
    gating_accuracy: number | null;
    canonical_accuracy: number | null;
    mean_input_tokens: number | null;
    mean_output_tokens: number | null;
    per_reader: Record<string, { answers: number; scored: number; gating_accuracy: number | null; canonical_accuracy: number | null }>;
  } | null;
  gates: {
    under_25_usd: boolean;
    tool_activation_ge_50pct: boolean;
    baseline_below_75pct: boolean | null;
    f6_build_ok: boolean;
    all_cells_completed: boolean;
    per_reader_ok: boolean;
  };
  r139_verdict: 'PASS' | 'FAIL' | 'INCOMPLETE';
  reasons: string[];
}

/** Summarizes a completed Stage-0 output directory and evaluates every R139 mechanical gate fail-closed. */
export function summarizeStage0(outDir: string, opts: { keyless?: boolean; capUsd?: number | null; ledgerPath?: string; runId?: string } = {}): Stage0Report {
  const metaPath = join(outDir, STAGE0_META_FILE);
  let meta: Stage0Meta | null = null;
  let corruptMeta = false;
  if (existsSync(metaPath)) {
    try { meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Stage0Meta; } catch { corruptMeta = true; }
  }
  const g = loadCellRecords(join(outDir, 'gbrain-agent'));
  const baseDir = join(outDir, 'baseline-file-agent');
  // Respect recorded gbrain_only metadata so a stale baseline-file-agent/ directory is never silently counted.
  const b = meta?.gbrain_only === true ? null : (existsSync(baseDir) ? loadCellRecords(baseDir) : null);
  const allReceiptModes = [...g.receiptModes, ...(b?.receiptModes ?? [])];
  const recordedKeyless = [...new Set(allReceiptModes.map(r => r.keyless).filter((v): v is boolean => v !== null))];
  const keyless = opts.keyless ?? meta?.keyless ?? (recordedKeyless.length === 1 ? recordedKeyless[0] : false);
  const capUsd = opts.capUsd ?? meta?.cap_usd ?? null;
  const windowCapUsd = meta?.window_cap_usd ?? null;
  const modeProblems: string[] = [];
  if (corruptMeta) modeProblems.push(`${STAGE0_META_FILE} is unreadable JSON`);
  if (recordedKeyless.length > 1) modeProblems.push('mixed keyless and paid cell receipts found in Stage-0 output directory');
  if (opts.keyless !== undefined && meta && typeof meta.keyless === 'boolean' && opts.keyless !== meta.keyless) {
    modeProblems.push(`requested keyless=${opts.keyless} disagrees with ${STAGE0_META_FILE} keyless=${meta.keyless}`);
  }
  if (recordedKeyless.length === 1 && recordedKeyless[0] !== keyless) {
    modeProblems.push(`receipts recorded keyless=${recordedKeyless[0]} but report mode resolved keyless=${keyless}`);
  }

  const toolTotals: Record<string, { calls: number; failed: number }> = {};
  let withTool = 0;
  for (const a of g.answers) {
    if (hasSucceededGbrainToolCall(a)) withTool++;
    for (const [name, c] of Object.entries(a.tool_calls ?? {})) {
      const cur = toolTotals[name] ??= { calls: 0, failed: 0 };
      cur.calls += c.calls;
      cur.failed += c.failed ?? 0;
    }
  }
  const activation = g.answers.length ? Math.round((withTool / g.answers.length) * 10000) / 10000 : null;
  const meanTok = (xs: AnswerRecord[], pick: (a: AnswerRecord) => number) => xs.length ? Math.round(xs.reduce((s, a) => s + pick(a), 0) / xs.length) : null;

  // Fail-closed SQLite ledger check: separate reconciled spend from open reservations, and compare run spend vs run cap and window spend vs window cap.
  const round4 = (n: number) => Math.round(n * 10000) / 10000;
  const ledgerPath = opts.ledgerPath ?? meta?.ledger_path ?? join(outDir, 'stage0-ledger.sqlite');
  let spendUsd: number | null = null;
  let reconciledUsd: number | null = null;
  let openReservationsUsd: number | null = null;
  let windowCommittedUsd: number | null = null;
  let runCommittedUsd: number | null = null;
  let ledgerMissing = false;
  if (existsSync(ledgerPath)) {
    try {
      const st = ledgerStatus({ ledgerPath, runId: opts.runId ?? meta?.run_id ?? null });
      if (st.state === 'sqlite') {
        reconciledUsd = round4(st.totals.reconciled_usd ?? 0);
        openReservationsUsd = round4(st.totals.open_reservations_usd ?? 0);
        windowCommittedUsd = round4(st.totals.committed_usd ?? 0);
        runCommittedUsd = round4(st.run?.committed_usd ?? st.totals.committed_usd ?? 0);
        spendUsd = openReservationsUsd > 0 ? null : reconciledUsd;
      } else {
        ledgerMissing = true;
      }
    } catch {
      ledgerMissing = true;
    }
  } else {
    ledgerMissing = true;
  }

  const gReaders = [...new Set(g.answers.map(a => a.reader))].sort();
  const gPerReader = Object.fromEntries(gReaders.map(r => {
    const sub = g.answers.filter(a => a.reader === r);
    const used = sub.filter(hasSucceededGbrainToolCall).length;
    return [r, {
      answers: sub.length,
      scored: sub.filter(a => a.outcome === 'scored').length,
      with_gbrain_tool_call: used,
      unforced_tool_activation_rate: sub.length ? Math.round((used / sub.length) * 10000) / 10000 : null,
      gating_accuracy: accuracyFor(sub, g.judgments, 'gating'),
      canonical_accuracy: accuracyFor(sub, g.judgments, 'descriptive'),
    }];
  }));
  const bPerReader = b ? Object.fromEntries([...new Set(b.answers.map(a => a.reader))].sort().map(r => {
    const sub = b.answers.filter(a => a.reader === r);
    return [r, {
      answers: sub.length,
      scored: sub.filter(a => a.outcome === 'scored').length,
      gating_accuracy: accuracyFor(sub, b.judgments, 'gating'),
      canonical_accuracy: accuracyFor(sub, b.judgments, 'descriptive'),
    }];
  })) : {};

  const expectedReaders = meta?.expected_readers?.length ? meta.expected_readers : gReaders;
  const expectedLimit = typeof meta?.expected_limit === 'number' && meta.expected_limit > 0 ? meta.expected_limit : null;
  const perReaderProblems: string[] = [];
  if (!expectedReaders.length) {
    perReaderProblems.push('no gbrain-agent reader answers were recorded');
  } else {
    for (const r of expectedReaders) {
      const gr = gPerReader[r];
      if (!gr || gr.answers === 0) {
        perReaderProblems.push(`gbrain-agent reader ${r} has no answers`);
        continue;
      }
      if (gr.scored === 0 || gr.scored < gr.answers) {
        perReaderProblems.push(`gbrain-agent reader ${r} scored ${gr.scored}/${gr.answers} answers`);
      }
      if (expectedLimit !== null && gr.scored < expectedLimit) {
        perReaderProblems.push(`gbrain-agent reader ${r} scored ${gr.scored} < expected ${expectedLimit} answers`);
      }
      if (gr.unforced_tool_activation_rate === null || gr.unforced_tool_activation_rate < STAGE0_MIN_TOOL_ACTIVATION) {
        perReaderProblems.push(`gbrain-agent reader ${r} tool activation ${gr.unforced_tool_activation_rate ?? 'n/a'} < ${STAGE0_MIN_TOOL_ACTIVATION}`);
      }
      const gJudged = scoredGatingJudgmentCount(g.answers.filter(a => a.reader === r), g.judgments);
      if (gr.gating_accuracy === null || gJudged < gr.scored) {
        perReaderProblems.push(`gbrain-agent reader ${r} has ${gJudged}/${gr.scored} scored gating judgments`);
      }
      if (b) {
        const br = bPerReader[r];
        if (!br || br.answers === 0) {
          perReaderProblems.push(`baseline-file-agent reader ${r} has no answers`);
        } else {
          if (br.scored === 0 || br.scored < br.answers) {
            perReaderProblems.push(`baseline-file-agent reader ${r} scored ${br.scored}/${br.answers} answers`);
          }
          if (expectedLimit !== null && br.scored < expectedLimit) {
            perReaderProblems.push(`baseline-file-agent reader ${r} scored ${br.scored} < expected ${expectedLimit} answers`);
          }
          const bJudged = scoredGatingJudgmentCount(b.answers.filter(a => a.reader === r), b.judgments);
          if (br.gating_accuracy === null || bJudged < br.scored) {
            perReaderProblems.push(`baseline-file-agent reader ${r} has ${bJudged}/${br.scored} scored gating judgments`);
          }
        }
      }
    }
  }

  const bGating = b ? accuracyFor(b.answers, b.judgments, 'gating') : null;
  const f6Totals = (g.f6Build?.totals ?? null) as { facts_inserted?: number } | null;
  const factsInserted = Number(f6Totals?.facts_inserted ?? 0);
  const f6Ok = g.f6Build?.ok === true && Number.isFinite(factsInserted) && factsInserted > 0;
  const allStopped = [...g.stopped, ...(b?.stopped ?? [])];
  const incompleteReceipts = [...g.incompleteReceipts, ...(b?.incompleteReceipts ?? [])];
  const missingReceipts = g.missingReceipts + (b?.missingReceipts ?? 0);
  const corruptLines = g.corruptLines + (b?.corruptLines ?? 0);
  const missingCellDirs = g.cellDirs === 0 || (b !== null && b.cellDirs === 0);
  const gScored = g.answers.filter(a => a.outcome === 'scored').length;
  const perReaderOk = perReaderProblems.length === 0;

  const gPerReaderToolOk = expectedReaders.length > 0 && expectedReaders.every(r => {
    const gr = gPerReader[r];
    return !!gr && gr.unforced_tool_activation_rate !== null && gr.unforced_tool_activation_rate >= STAGE0_MIN_TOOL_ACTIVATION;
  });
  const runCapOk = capUsd === null || (runCommittedUsd !== null && runCommittedUsd <= capUsd + 1e-6);
  const windowCapOk = windowCapUsd === null || (windowCommittedUsd !== null && windowCommittedUsd <= windowCapUsd + 1e-6);
  const gates = {
    under_25_usd: !ledgerMissing && openReservationsUsd === 0 && windowCommittedUsd !== null && windowCommittedUsd < 25 && runCapOk && windowCapOk,
    tool_activation_ge_50pct: activation !== null && activation >= STAGE0_MIN_TOOL_ACTIVATION && gPerReaderToolOk,
    baseline_below_75pct: b ? (bGating !== null && bGating < STAGE0_MAX_BASELINE_ACCURACY) : null,
    f6_build_ok: f6Ok,
    all_cells_completed: allStopped.length === 0 && incompleteReceipts.length === 0 && missingReceipts === 0 && !missingCellDirs && corruptLines === 0 && g.answers.length > 0 && gScored > 0 && modeProblems.length === 0,
    per_reader_ok: perReaderOk,
  };
  const reasons: string[] = [];
  if (ledgerMissing || windowCommittedUsd === null) reasons.push('missing or unreadable Stage-0 SQLite ledger; total spend cannot be verified');
  else if (openReservationsUsd && openReservationsUsd > 0) reasons.push(`Stage-0 ledger holds $${openReservationsUsd} in unsettled open reservations; reconciled spend is unresolved`);
  else if (!gates.under_25_usd) reasons.push(`spend (run $${runCommittedUsd}, window $${windowCommittedUsd}) exceeds R139 Stage-0 cap${capUsd !== null ? ` (run $${capUsd}${windowCapUsd !== null ? `, window $${windowCapUsd}` : ''})` : ' ($25)'}`);
  if (!gates.tool_activation_ge_50pct) reasons.push(`unforced gbrain tool activation ${activation ?? 'n/a'} < ${STAGE0_MIN_TOOL_ACTIVATION}`);
  if (gates.baseline_below_75pct === false) reasons.push(`baseline-file-agent gating accuracy ${bGating ?? 'n/a'} >= ${STAGE0_MAX_BASELINE_ACCURACY} (ceiling too high)`);
  if (!gates.f6_build_ok) reasons.push(`F6 conversation fact extraction did not record ok=true with facts_inserted > 0 (facts_inserted=${factsInserted})`);
  if (allStopped.length) reasons.push(`cell stopped before completion: ${allStopped.join('; ')}`);
  if (incompleteReceipts.length) reasons.push(`incomplete or invalid cell receipt(s): ${incompleteReceipts.join(', ')}`);
  if (missingReceipts > 0) reasons.push(`${missingReceipts} cell directory(ies) are missing or have unreadable receipt.json`);
  if (missingCellDirs) reasons.push('expected cell output directory has no cell subdirectories');
  if (corruptLines > 0) reasons.push(`${corruptLines} corrupt or truncated NDJSON line(s) detected in Stage-0 output`);
  if (g.answers.length === 0 || gScored === 0) reasons.push('gbrain-agent recorded zero scored answers');
  reasons.push(...modeProblems, ...perReaderProblems);

  const hasFailure = reasons.length > 0;
  if (gates.baseline_below_75pct === null) {
    reasons.push('baseline-file-agent was not run (--gbrain-only); R139 <75% ceiling must be verified separately');
  }
  const verdict: Stage0Report['r139_verdict'] = hasFailure ? 'FAIL' : gates.baseline_below_75pct === null ? 'INCOMPLETE' : 'PASS';
  return {
    schema: STAGE0_SCHEMA,
    keyless,
    evidence_kind: keyless ? 'keyless-rehearsal' : 'paid-stage0',
    paid_window: keyless ? null : (meta?.paid_window ?? null),
    cap_usd: capUsd,
    window_cap_usd: windowCapUsd,
    spend_usd: spendUsd,
    reconciled_usd: reconciledUsd,
    open_reservations_usd: openReservationsUsd,
    window_committed_usd: windowCommittedUsd,
    run_committed_usd: runCommittedUsd,
    gbrain_agent: {
      answers: g.answers.length,
      scored: gScored,
      with_gbrain_tool_call: withTool,
      unforced_tool_activation_rate: activation,
      tool_activation_note: 'structural for the tool-only gbrain-agent arm (all data tools are gbrain tools); counts only successful tool calls (calls > failed) and verifies end-to-end dispatch',
      tool_calls: toolTotals,
      f6_build: g.f6Build,
      stopped: g.stopped,
      gating_accuracy: accuracyFor(g.answers, g.judgments, 'gating'),
      canonical_accuracy: accuracyFor(g.answers, g.judgments, 'descriptive'),
      mean_input_tokens: meanTok(g.answers, a => a.provider_input_tokens ?? a.usage.input),
      mean_output_tokens: meanTok(g.answers, a => a.usage.output),
      per_reader: gPerReader,
    },
    baseline_file_agent: b ? {
      answers: b.answers.length,
      scored: b.answers.filter(a => a.outcome === 'scored').length,
      stopped: b.stopped,
      gating_accuracy: bGating,
      canonical_accuracy: accuracyFor(b.answers, b.judgments, 'descriptive'),
      mean_input_tokens: meanTok(b.answers, a => a.provider_input_tokens ?? a.usage.input),
      mean_output_tokens: meanTok(b.answers, a => a.usage.output),
      per_reader: bPerReader,
    } : null,
    gates,
    r139_verdict: verdict,
    reasons,
  };
}

/** Deterministic loopback fake provider for `--keyless` Stage-0 rehearsals (Voyage embed/rerank + Anthropic/OpenAI/Gemini/Particle chat + F6 extraction). */
export async function startKeylessStage0Upstream(): Promise<{ url: string; close: () => Promise<void> }> {
  const dim = 1024;
  const vec = (text: string) => {
    const out = new Array<number>(dim).fill(0);
    for (let i = 0; i < text.length; i++) out[(text.charCodeAt(i) * 31 + i) % dim] += 1;
    const norm = Math.hypot(...out) || 1;
    return out.map(v => v / norm);
  };
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const send = (obj: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (path.endsWith('/embeddings')) {
      const inputs: string[] = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
      return send({ object: 'list', data: inputs.map((t, i) => ({ object: 'embedding', index: i, embedding: vec(String(t)) })), model: body.model ?? 'voyage-4', usage: { total_tokens: Math.max(1, inputs.length * 12) } });
    }
    if (path.endsWith('/rerank')) {
      const docs: string[] = Array.isArray(body.documents) ? body.documents : [];
      return send({ data: docs.map((_, i) => ({ index: i, relevance_score: Math.max(0.05, 1 - i * 0.05) })), model: body.model ?? 'rerank-3-lite', usage: { total_tokens: Math.max(1, docs.length * 8) } });
    }
    const rawStr = JSON.stringify(body);
    const judgeJson = (pass: boolean) => JSON.stringify({ score: pass ? 1.0 : 0.0, reason: pass ? 'Verified fact_hit match.' : 'Missing required evidence.' });
    // F6 conversation fact extraction or Anthropic judge (Anthropic Messages, no tools)
    if (path.endsWith('/messages') && !body.tools?.length) {
      const isJudge = /rubric|criterion|evaluate|score/i.test(rawStr) && !/extract.*facts|conversation transcript/i.test(rawStr);
      if (isJudge) {
        const pass = /fact_hit/i.test(rawStr);
        return send({ id: 'msg_j', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: judgeJson(pass) }], stop_reason: 'end_turn', usage: { input_tokens: 80, output_tokens: 18 } });
      }
      const payload = { facts: [{ fact: 'Maya adopted Biscuit from the riverside animal shelter [fact_hit]', kind: 'preference', entity: 'Maya', valid_from: '2023-06-03' }] };
      return send({ id: 'msg_ext', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: JSON.stringify(payload) }], stop_reason: 'end_turn', usage: { input_tokens: 120, output_tokens: 45 } });
    }
    // OpenAI Responses API (Sol reader or Astra/4.1-mini judge)
    if (path.endsWith('/responses')) {
      if (!body.tools?.length) {
        const pass = /fact_hit/i.test(rawStr);
        return send({ id: 'resp_j', status: 'completed', model: body.model, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: judgeJson(pass) }] }], usage: { input_tokens: 80, output_tokens: 18 } });
      }
      const hasToolResult = Array.isArray(body.input) && body.input.some((x: any) => x.type === 'function_call_output');
      const toolNames: string[] = (body.tools ?? []).map((t: any) => t.name);
      if (!hasToolResult) {
        const call = toolNames.includes('query') ? { name: 'query', arguments: JSON.stringify({ query: 'trail running' }) } : { name: 'grep', arguments: JSON.stringify({ pattern: 'trail', files_only: true }) };
        return send({ id: 'resp_1', status: 'completed', model: body.model, output: [{ type: 'function_call', call_id: 'c1', ...call }], usage: { input_tokens: 100, output_tokens: 20 } });
      }
      const answer = toolNames.includes('query') ? 'Verified via gbrain query facts block [fact_hit].' : 'The history does not say.';
      return send({ id: 'resp_2', status: 'completed', model: body.model, output: [{ type: 'function_call', call_id: 'c2', name: 'submit_answer', arguments: JSON.stringify({ answer }) }], usage: { input_tokens: 140, output_tokens: 25 } });
    }
    // Anthropic Messages API with tools (Opus reader)
    if (path.endsWith('/messages')) {
      const msgs: any[] = Array.isArray(body.messages) ? body.messages : [];
      const hasToolResult = msgs.some(m => Array.isArray(m.content) && m.content.some((b: any) => b.type === 'tool_result'));
      const toolNames: string[] = (body.tools ?? []).map((t: any) => t.name);
      if (!hasToolResult) {
        const call = toolNames.includes('query') ? { name: 'query', input: { query: 'trail running' } } : { name: 'grep', input: { pattern: 'trail', files_only: true } };
        return send({ id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'tool_use', id: 'tu_1', ...call }], stop_reason: 'tool_use', usage: { input_tokens: 100, output_tokens: 20 } });
      }
      const answer = toolNames.includes('query') ? 'Verified via gbrain query facts block [fact_hit].' : 'The history does not say.';
      return send({ id: 'msg_2', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'tool_use', id: 'tu_2', name: 'submit_answer', input: { answer } }], stop_reason: 'tool_use', usage: { input_tokens: 140, output_tokens: 25 } });
    }
    // OpenAI-compatible Chat Completions (Gemini Neon / Particle / canonical judge)
    if (!body.tools?.length) {
      const pass = /fact_hit/i.test(rawStr);
      return send({ id: 'cc_j', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: judgeJson(pass) }, finish_reason: 'stop' }], usage: { prompt_tokens: 80, completion_tokens: 18 } });
    }
    const msgs: any[] = Array.isArray(body.messages) ? body.messages : [];
    const hasToolResult = msgs.some(m => m.role === 'tool');
    const toolNames: string[] = (body.tools ?? []).map((t: any) => t.function?.name);
    if (!hasToolResult) {
      const call = toolNames.includes('query') ? { name: 'query', arguments: JSON.stringify({ query: 'trail running' }) } : { name: 'grep', arguments: JSON.stringify({ pattern: 'trail', files_only: true }) };
      return send({ id: 'cc_1', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc_1', type: 'function', function: call }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 20 } });
    }
    const answer = toolNames.includes('query') ? 'Verified via gbrain query facts block [fact_hit].' : 'The history does not say.';
    return send({ id: 'cc_2', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc_2', type: 'function', function: { name: 'submit_answer', arguments: JSON.stringify({ answer }) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 140, completion_tokens: 25 } });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as { port: number };
  return { url: `http://127.0.0.1:${addr.port}`, close: () => new Promise<void>((r, j) => server.close(e => (e ? j(e) : r()))) };
}

export interface RunStage0Options extends Stage0PlanOptions {
  out: string;
  keyless: boolean;
  paidWindow?: string;
  windowCapUsd?: number;
  ledgerPath?: string;
  windowLedgerRoot?: string;
  gbrain?: string;
}

/** Executes the Stage-0 mechanical smoke (keyless loopback fake or guarded <$25 paid run) behind an authenticated MeteringProxy + window-bound SQLite ledger. */
export async function runStage0(opts: RunStage0Options): Promise<Stage0Report> {
  const plan = buildStage0Plan(opts);
  if (!opts.keyless) {
    if (!opts.paidWindow || !STAGE0_WINDOW_ID_RE.test(opts.paidWindow)) {
      throw decideError({
        code: 'PAID_FLAGS_MISSING',
        message: '--paid requires a valid --paid-window <unit> granted by GBEV-3',
        why: 'paid Stage-0 runs spend real provider credits and require an explicit granted window',
        fix: { next: 'ask_user', user_message: 'obtain PAID WINDOW GO from GBEV-3 before running --paid' },
      });
    }
    if (!(typeof opts.windowCapUsd === 'number' && Number.isFinite(opts.windowCapUsd) && opts.windowCapUsd >= plan.cap_usd && opts.windowCapUsd <= STAGE0_MAX_CAP_USD)) {
      throw decideError({
        code: 'BUDGET_CAP',
        message: `--paid requires --window-cap-usd >= --cap-usd ($${plan.cap_usd}) and <= $${STAGE0_MAX_CAP_USD}, got ${String(opts.windowCapUsd)}`,
        why: 'every paid Stage-0 run binds its cumulative window cap strictly under $25 at the runner boundary',
        fix: { next: 'run', argv: [...FRONT, 'plan'], user_message: 'pass --window-cap-usd matching the granted window cap (< $25)' },
      });
    }
  }
  if (!opts.keyless && opts.ledgerPath !== undefined) {
    throw decideError({
      code: 'SPEC_INVALID',
      message: '--paid binds to the canonical window ledger and does not allow ledgerPath overrides',
      why: 'allowing an alternate ledgerPath on a paid run could reopen an exhausted window allowance',
      fix: { next: 'run', argv: [...FRONT, 'plan'], user_message: 'omit ledgerPath on paid runs so the window ledger enforces cumulative spend' },
    });
  }
  const outDir = resolve(opts.out);
  const ledgerPath = opts.keyless ? (opts.ledgerPath ?? join(outDir, 'stage0-ledger.sqlite')) : stage0WindowLedgerPath(opts.paidWindow!, opts.windowLedgerRoot);
  const metaPath = join(outDir, STAGE0_META_FILE);
  if (existsSync(metaPath)) {
    let prior: Stage0Meta;
    try { prior = JSON.parse(readFileSync(metaPath, 'utf8')) as Stage0Meta; } catch {
      throw decideError({ code: 'SPEC_INVALID', message: `existing ${STAGE0_META_FILE} in ${outDir} is corrupt JSON; refuse to overwrite or resume`, why: 'reusing a Stage-0 output directory requires intact run metadata', fix: { next: 'run', argv: [...FRONT, 'run', '--out', '<a fresh directory>'] } });
    }
    const wantWindow = opts.keyless ? null : (opts.paidWindow ?? null);
    const wantGbrainOnly = opts.gbrainOnly === true;
    if (prior.keyless !== opts.keyless || prior.paid_window !== wantWindow || prior.ledger_path !== ledgerPath || prior.gbrain_only !== wantGbrainOnly) {
      throw decideError({
        code: 'SPEC_INVALID',
        message: `refusing to reuse ${outDir}: existing run metadata (keyless=${prior.keyless}, paid_window=${prior.paid_window}, gbrain_only=${prior.gbrain_only}) does not match this invocation`,
        why: 'reusing an output directory across different windows, modes, or arm sets could mix receipts and misreport spend',
        fix: { next: 'run', argv: [...FRONT, 'run', '--out', '<a fresh directory>'] },
      });
    }
  }
  mkdirSync(outDir, { recursive: true });
  mkdirSync(resolve(ledgerPath, '..'), { recursive: true });
  const programCapUsd = opts.keyless ? plan.cap_usd : opts.windowCapUsd!;
  if (!existsSync(ledgerPath)) {
    initLedger({ ledgerPath, programCapUsd, reason: `BN10-agent Stage-0 mechanical smoke (${opts.keyless ? 'keyless' : `paid:${opts.paidWindow}`})` });
  }
  const priorStatus = ledgerStatus({ ledgerPath });
  const effectiveCap = Math.min(priorStatus.totals.program_cap_usd ?? programCapUsd, programCapUsd);
  const committedSoFar = priorStatus.totals.committed_usd ?? 0;
  const remainingUsd = Math.round(Math.max(0, effectiveCap - committedSoFar) * 10000) / 10000;
  if (remainingUsd <= 0) {
    throw decideError({
      code: 'BUDGET_CAP',
      message: `Stage-0 window ${opts.paidWindow ?? 'keyless'} has no remaining allowance ($${committedSoFar} committed of $${effectiveCap})`,
      why: 'retrying or resuming a Stage-0 window cannot exceed its cumulative granted cap',
      fix: { next: 'ask_user', user_message: 'request a new granted window before running Stage-0 again' },
    });
  }
  const lease = BudgetRun.open({
    runner: 'bn10-agent-stage0',
    budgetUsd: Math.min(plan.cap_usd, remainingUsd),
    estimateUsd: Math.min(plan.estimate_usd, remainingUsd),
    ledgerPath,
    programCapUsd: effectiveCap,
  });
  const runId = lease.runId;
  const allCells = [plan.gbrain_cell, ...(plan.baseline_cell ? [plan.baseline_cell] : [])];
  const routeCaps = { caps: { ...DEFAULT_ROUTE_CAPS, ...pinnedJudgeRouteCaps(allCells.flatMap(c => c.arms)) }, slots: { ...DEFAULT_ROUTE_CLASSES }, defaultClass: 'extraction' };
  const ENV_KEYS = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY', 'PARTICLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL', 'VOYAGE_BASE_URL', 'PARTICLE_BASE_URL', 'GEMINI_OPENAI_BASE_URL', 'GOOGLE_GENERATIVE_AI_BASE_URL', 'GBRAIN_EVALS_QA_CACHE', 'SHOOTOUT_CELL_TOKEN', 'SHOOTOUT_PROXY_CONTROL_TOKEN'];
  const savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  const origFetch = globalThis.fetch;
  let fake: { url: string; close: () => Promise<void> } | null = null;
  let proxy: MeteringProxy | null = null;
  try {
    let corpus: Corpus | undefined;
    let proxyEnv: Record<string, string | undefined>;
    if (opts.keyless) {
      // Fail-closed keyless containment: blank every provider key in process.env and refuse any non-loopback HTTP request.
      const dummyKeys = keylessKeys();
      for (const [k, v] of Object.entries(dummyKeys)) process.env[k] = v;
      Object.assign(process.env, { GOOGLE_GENERATIVE_AI_API_KEY: dummyKeys.GEMINI_API_KEY, GBRAIN_EVALS_QA_CACHE: join(outDir, 'qa-cache') });
      globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
        const target = new URL(String(input instanceof Request ? input.url : input));
        if (target.hostname !== '127.0.0.1' && target.hostname !== 'localhost' && target.hostname !== '::1') {
          throw new Error(`keyless Stage-0 refused non-loopback request to ${target.origin}${target.pathname}`);
        }
        return origFetch(input as any, init);
      }) as typeof fetch;
      fake = await startKeylessStage0Upstream();
      proxyEnv = { ...dummyKeys };
      const raw = JSON.parse(readFileSync(join(REPO_ROOT, 'test/eval/fixtures/q1-cell/locomo-shaped.json'), 'utf8')) as { conversations: Corpus['conversations']; questions: MemoryQuestion[] };
      corpus = { benchmark: 'fixture', conversations: raw.conversations.slice(0, 1), questions: raw.questions.filter(q => q.conversation === raw.conversations[0].id).slice(0, Math.min(plan.dataset.limit, 2)), source: { name: 'LoCoMo-shaped fixture (invented)', files: [{ path: 'test/eval/fixtures/q1-cell/locomo-shaped.json', sha256: 'fixture' }], revision: 'repo', license: 'MIT' } };
    } else {
      // Clone process.env BEFORE runCell's metering() overwrites process.env keys with dummy proxy placeholders.
      proxyEnv = { ...process.env };
      if (!plan.includes_particle) {
        delete proxyEnv.PARTICLE_API_KEY;
        delete process.env.PARTICLE_API_KEY;
      }
      await fetchDataset(plan.dataset.benchmark, { only: new Set(plan.dataset.conversations) });
    }
    const cellToken = randomBytes(16).toString('hex');
    const controlToken = randomBytes(16).toString('hex');
    Object.assign(process.env, { SHOOTOUT_CELL_TOKEN: cellToken, SHOOTOUT_PROXY_CONTROL_TOKEN: controlToken });
    proxy = new MeteringProxy({
      hostname: '127.0.0.1', port: 0,
      ...(fake ? { upstream: keylessUpstream(fake.url) } : {}),
      cellToken,
      controlToken,
      policy: { lease, env: proxyEnv, routeCaps, streaming: 'refuse', usageLog: join(outDir, 'usage.ndjson') },
    });
    proxy.start();
    const proxyUrl = `http://127.0.0.1:${proxy.port}`;
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(proxyUrl)) throw new Error(`MeteringProxy failed to bind loopback port: ${proxyUrl}`);
    if (opts.keyless && !proxy.status().keyless) throw new Error('keyless Stage-0 proxy did not verify as keyless');

    const resolvedLimit = opts.keyless ? corpus!.questions.length : plan.dataset.limit;
    const meta: Stage0Meta = {
      schema: STAGE0_SCHEMA,
      keyless: opts.keyless,
      paid_window: opts.keyless ? null : (opts.paidWindow ?? null),
      run_id: runId,
      cap_usd: plan.cap_usd,
      window_cap_usd: opts.keyless ? null : (opts.windowCapUsd ?? null),
      ledger_path: ledgerPath,
      expected_readers: plan.readers,
      expected_limit: resolvedLimit,
      gbrain_only: opts.gbrainOnly === true,
    };
    writeFileSync(join(outDir, STAGE0_META_FILE), JSON.stringify(meta, null, 2) + '\n');

    // Keep GBRAIN_UNDER_TEST env overlays resolved inside systemFor (after metering() scrubs real provider keys on paid runs).
    const gbrainOverride = opts.gbrain ? resolveGbrainUnderTest(opts.gbrain) : undefined;
    const hasExplicitGbrain = Boolean(opts.gbrain ?? gbrainSpecFrom(process.argv));
    const keylessInstalledIdentity = opts.keyless && !hasExplicitGbrain
      ? verifiedInstalledGbrainIdentity(productIdentityFor(resolveGbrainUnderTest(null)))
      : null;
    const runOne = async (def: CellDefinition, sub: string) => {
      let cellDef = def;
      if (opts.keyless) {
        const installedSha = keylessInstalledIdentity ? (keylessInstalledIdentity.loaded_git_head ?? keylessInstalledIdentity.declared_sha) : null;
        const keylessPinPatch = keylessInstalledIdentity && def.system === 'gbrain-defaults'
          ? {
              ...(keylessInstalledIdentity.version && installedSha
                ? { gbrain_build: { release: `v${keylessInstalledIdentity.version}`, commit: installedSha } }
                : {}),
              ...(def.launch
                ? {
                    launch: {
                      ...def.launch,
                      env: {
                        ...def.launch.env,
                        ...(installedSha ? { GBRAIN_SHA: installedSha } : {}),
                        ...(keylessInstalledIdentity.package_sha256 ? { GBRAIN_PACKAGE_SHA256: keylessInstalledIdentity.package_sha256 } : {}),
                      },
                    },
                  }
                : {}),
            }
          : {};
        cellDef = { ...def, ...keylessPinPatch, selection: { kind: 'all' as const }, only_conversations: undefined };
      }
      await runCell(cellDef, {
        out: join(outDir, sub),
        limit: resolvedLimit,
        providerProxy: proxyUrl,
        keyless: opts.keyless,
        paidWindow: opts.keyless ? null : (opts.paidWindow ?? null),
        gbrain: gbrainOverride,
        probeIntervalMs: 10,
        probeTimeoutMs: 2000,
      }, opts.keyless ? { corpus } : {});
    };
    await runOne(plan.gbrain_cell, 'gbrain-agent');
    if (plan.baseline_cell) await runOne(plan.baseline_cell, 'baseline-file-agent');
    const report = summarizeStage0(outDir, { keyless: opts.keyless, capUsd: plan.cap_usd, ledgerPath, runId });
    writeFileSync(join(outDir, 'stage0-report.json'), JSON.stringify(report, null, 2) + '\n');
    return report;
  } finally {
    globalThis.fetch = origFetch;
    proxy?.stop();
    await fake?.close().catch(() => {});
    closeRun(ledgerPath, runId);
    for (const [k, v] of Object.entries(savedEnv)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

async function main(argv: string[]) {
  const [sub, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      out: { type: 'string' },
      readers: { type: 'string' },
      limit: { type: 'string' },
      'cap-usd': { type: 'string' },
      'paid-window': { type: 'string' },
      'window-cap-usd': { type: 'string' },
      gbrain: { type: 'string' },
      keyless: { type: 'boolean', default: false },
      paid: { type: 'boolean', default: false },
      'gbrain-only': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });
  const readers = values.readers ? values.readers.split(',').map(s => s.trim()).filter(Boolean) : undefined;
  const limit = values.limit !== undefined ? Number(values.limit) : undefined;
  const capUsd = values['cap-usd'] !== undefined ? Number(values['cap-usd']) : undefined;
  const windowCapUsd = values['window-cap-usd'] !== undefined ? Number(values['window-cap-usd']) : undefined;
  if (sub === 'plan') {
    const plan = buildStage0Plan({ readers, limit, capUsd, out: values.out, gbrainOnly: values['gbrain-only'] });
    if (values.json) { console.log(JSON.stringify(plan, null, 2)); return; }
    console.log(`BN10-agent Stage-0 mechanical smoke plan (gbrain ${plan.gbrain_version} @ ${plan.gbrain_sha.slice(0, 10)})`);
    console.log(`Dataset:  ${plan.dataset.set} (${plan.dataset.benchmark} ${plan.dataset.split}, ${plan.dataset.conversations.join(',')}, ${plan.dataset.limit}/${plan.dataset.total_questions} questions)`);
    console.log(`Readers:  ${plan.readers.join(', ')}${plan.includes_particle ? ' (INCLUDES particle-1 — requires crew Particle window)' : ' (zero Particle calls)'}`);
    console.log(`Estimate: $${plan.estimate_usd} (gbrain-agent $${plan.gbrain_estimate_usd} + baseline-file-agent $${plan.baseline_estimate_usd}) under cap $${plan.cap_usd} (R139 <$25)`);
    console.log(`Gates:    spend < $25 | unforced gbrain tool activation >= 50% | baseline-file-agent < 75% | f6_build.ok`);
    console.log(`Run:      ${plan.run_command}`);
    return;
  }
  if (sub === 'run') {
    if (!values.out) throw decideError({ code: 'SPEC_INVALID', message: 'run requires --out <dir>', why: 'Stage-0 writes its cells, ledger and report under --out', fix: { next: 'run', argv: [...FRONT, 'run', '--out', '<dir>', '--keyless'] } });
    if (values.keyless === values.paid) throw decideError({ code: 'SPEC_INVALID', message: 'pass exactly one of --keyless or --paid', why: 'keyless rehearsals never touch real providers; paid runs require explicit consent and a cap < $25', fix: { next: 'run', argv: [...FRONT, 'run', '--out', values.out, '--keyless'] } });
    if (values.paid) requireRs1Window(argv, { what: 'BN10-agent Stage-0 mechanical smoke', keyless: false, caps: () => [{ label: '--cap-usd', usd: capUsd ?? STAGE0_DEFAULT_CAP_USD }] });
    const report = await runStage0({ out: values.out, keyless: values.keyless, paidWindow: values['paid-window'], windowCapUsd, readers, limit, capUsd, gbrainOnly: values['gbrain-only'], gbrain: values.gbrain });
    console.log(JSON.stringify(report, null, 2));
    if (report.r139_verdict !== 'PASS') process.exitCode = 1;
    return;
  }
  if (sub === 'report') {
    if (!values.out) throw decideError({ code: 'SPEC_INVALID', message: 'report requires --out <dir>', why: 'report reads the completed Stage-0 output directory', fix: { next: 'run', argv: [...FRONT, 'report', '--out', '<dir>'] } });
    const report = summarizeStage0(resolve(values.out));
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  throw decideError({ code: 'SPEC_INVALID', message: `unknown subcommand ${JSON.stringify(sub ?? '')}; use plan, run, or report`, why: 'stage0-smoke.ts exposes plan, run and report', fix: { next: 'run', argv: [...FRONT, 'plan'] } });
}

if (import.meta.main) main(process.argv.slice(2)).catch(e => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
