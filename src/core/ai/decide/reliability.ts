/**
 * Pure TypeScript decider reliability rollup over existing decide store
 * aggregates (`receiptStats`, `slotUsage`, `recentResolvedModels`).
 *
 * Invariants (Wave B1 / E1):
 * - Zero new engine SQL and zero schema migrations.
 * - Never averages quantiles: bucket `p50_latency` and `p95_latency` are
 *   preserved verbatim per `(slot, mode, outcome, error_reason)` bucket.
 * - Never mixes denominators: `receipt_rows`, `decisions`, and `model_rows`
 *   are reported separately; all outcome/error/fallback rates divide strictly
 *   by `receipt_rows` (yielding `null` on zero rows, never `NaN`).
 * - Never fabricates per-model splits when a slot observed >1 resolved model
 *   in the window; such slots are listed in `mixed_model_slots` instead.
 */
import type { BrainEngine } from '../../engine.ts';
import type { DecideSlot } from './types.ts';
import {
  recentResolvedModels,
  receiptStats,
  slotUsage,
  type ReceiptStats,
  type SlotUsage,
} from './store.ts';

export interface ResolvedModelStat {
  slot: string;
  provider: string;
  model_resolved: string;
  n: number;
  last_at: string;
}

export interface ReliabilityDenominators {
  /** Sum of receipt rows across `receiptStats` buckets (rate denominator). */
  receipt_rows: number;
  /** Distinct `decision_id` count when scoped to a single slot; `null` on multi-slot rollups where co-packed slots can share a `decision_id`. */
  decisions: number | null;
  /** Sum of per-slot distinct `decision_id` counts across the included slots (always available without extra SQL). */
  slot_decisions: number;
  /** Receipt rows carrying a non-null `model_resolved` from `recentResolvedModels`. */
  model_rows: number;
}

export interface ReliabilityCounts {
  ok: number;
  incomplete: number;
  error: number;
  timeout: number;
  malformed: number;
  fallback: number;
  skipped: number;
  egress: number;
}

export interface ReliabilityLatencyBucket {
  slot: string;
  mode: string;
  outcome: string;
  error_reason: string | null;
  n: number;
  p50_ms: number | null;
  p95_ms: number | null;
}

export interface DeciderReliabilitySummary {
  denominators: ReliabilityDenominators;
  counts: ReliabilityCounts;
  ok_rate: number | null;
  incomplete_rate: number | null;
  error_rate: number | null;
  timeout_rate: number | null;
  malformed_rate: number | null;
  fallback_rate: number | null;
  skip_rate: number | null;
  egress_rate: number | null;
  input_tokens: number;
  /** Verbatim per-bucket quantiles from `receiptStats`; never averaged. */
  latency_buckets: ReliabilityLatencyBucket[];
}

export interface SlotReliability extends DeciderReliabilitySummary {
  slot: string;
  models: string[];
  mixed_models: boolean;
}

export interface ModelReliability extends DeciderReliabilitySummary {
  model_resolved: string;
  providers: string[];
  slots: string[];
}

export interface DeciderReliabilityReport {
  since_hours: number;
  overall: DeciderReliabilitySummary;
  by_slot: SlotReliability[];
  by_model: ModelReliability[];
  /** Slots with >1 resolved model in the window; omitted from `by_model` to avoid fabricated splits. */
  mixed_model_slots: string[];
  /** Single-model slots that also hold NULL-model receipts (e.g. pre-call skips or unresolved errors); omitted from `by_model` so unattributed rows are never charged to a model. */
  partial_model_slots: string[];
}

export interface AggregateReliabilityInput {
  sinceHours: number;
  stats: readonly ReceiptStats[];
  usage: readonly SlotUsage[];
  resolvedModels: readonly ResolvedModelStat[];
}

/**
 * Structural/no-op skip reasons that reflect missing/ineligible input or a
 * cache hit rather than a runtime/policy fallback away from the decider.
 */
const STRUCTURAL_SKIP_REASONS = new Set<string>([
  'no_entity',
  'no_candidates',
  'cache_hit',
  'no_embedding',
  'shadow_queue_full',
]);

/** Mirrors `decideSlotUsage` egress predicate in `engine-sql/decide-store.ts` (independently of outcome). */
function isEgressReason(reason: string | null): boolean {
  return reason !== null && (reason.startsWith('egress') || reason === 'denied_source' || reason === 'missing_provenance');
}

function safeRate(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

function summarizeBuckets(
  stats: readonly ReceiptStats[],
  slotDecisions: number,
  modelRows: number,
  singleSlot: boolean,
): DeciderReliabilitySummary {
  let receiptRows = 0;
  let ok = 0;
  let incomplete = 0;
  let error = 0;
  let timeout = 0;
  let malformed = 0;
  let fallback = 0;
  let skipped = 0;
  let egress = 0;
  let inputTokens = 0;
  const latencyBuckets: ReliabilityLatencyBucket[] = [];

  for (const s of stats) {
    const n = s.n;
    receiptRows += n;
    inputTokens += s.input_tokens;
    const reason = s.error_reason ?? null;

    if (isEgressReason(reason)) egress += n;
    if (reason === 'timeout' || reason === 'late') timeout += n;
    else if (reason === 'malformed_response') malformed += n;

    if (s.outcome === 'error') {
      error += n;
    } else if (s.outcome === 'skipped') {
      skipped += n;
      if (reason === null || !STRUCTURAL_SKIP_REASONS.has(reason)) fallback += n;
    } else if (s.outcome === 'fallback_regex') {
      fallback += n;
    } else if (s.outcome === 'incomplete') {
      incomplete += n;
    } else {
      ok += n;
    }

    latencyBuckets.push({
      slot: s.slot,
      mode: s.mode,
      outcome: s.outcome,
      error_reason: reason,
      n,
      p50_ms: s.p50_latency,
      p95_ms: s.p95_latency,
    });
  }

  return {
    denominators: {
      receipt_rows: receiptRows,
      decisions: singleSlot ? slotDecisions : null,
      slot_decisions: slotDecisions,
      model_rows: modelRows,
    },
    counts: {
      ok,
      incomplete,
      error,
      timeout,
      malformed,
      fallback,
      skipped,
      egress,
    },
    ok_rate: safeRate(ok, receiptRows),
    incomplete_rate: safeRate(incomplete, receiptRows),
    error_rate: safeRate(error, receiptRows),
    timeout_rate: safeRate(timeout, receiptRows),
    malformed_rate: safeRate(malformed, receiptRows),
    fallback_rate: safeRate(fallback, receiptRows),
    skip_rate: safeRate(skipped, receiptRows),
    egress_rate: safeRate(egress, receiptRows),
    input_tokens: inputTokens,
    latency_buckets: latencyBuckets,
  };
}

export function aggregateDeciderReliability(input: AggregateReliabilityInput): DeciderReliabilityReport {
  const statsBySlot = new Map<string, ReceiptStats[]>();
  const usageBySlot = new Map<string, SlotUsage>();
  const modelsBySlot = new Map<string, ResolvedModelStat[]>();
  const allSlots = new Set<string>();

  for (const s of input.stats) {
    allSlots.add(s.slot);
    let list = statsBySlot.get(s.slot);
    if (!list) { list = []; statsBySlot.set(s.slot, list); }
    list.push(s);
  }
  for (const u of input.usage) {
    allSlots.add(u.slot);
    usageBySlot.set(u.slot, u);
  }
  for (const m of input.resolvedModels) {
    allSlots.add(m.slot);
    let list = modelsBySlot.get(m.slot);
    if (!list) { list = []; modelsBySlot.set(m.slot, list); }
    list.push(m);
  }

  const sortedSlots = [...allSlots].sort();
  const bySlot: SlotReliability[] = [];
  const mixedModelSlots: string[] = [];
  const partialModelSlots: string[] = [];

  interface ModelAcc {
    providers: Set<string>;
    slots: string[];
    stats: ReceiptStats[];
    decisions: number;
    modelRows: number;
  }
  const byModelAcc = new Map<string, ModelAcc>();

  let totalDecisions = 0;
  let totalModelRows = 0;

  for (const slot of sortedSlots) {
    const slotStats = statsBySlot.get(slot) ?? [];
    const slotU = usageBySlot.get(slot);
    const slotModels = modelsBySlot.get(slot) ?? [];
    const decisions = slotU?.decisions ?? 0;
    const modelRows = slotModels.reduce((acc, r) => acc + r.n, 0);
    totalDecisions += decisions;
    totalModelRows += modelRows;

    const distinctModels = [...new Set(slotModels.map((m) => m.model_resolved).filter(Boolean))].sort();
    const mixed = distinctModels.length > 1;
    if (mixed) mixedModelSlots.push(slot);

    const summary = summarizeBuckets(slotStats, decisions, modelRows, true);
    bySlot.push({
      slot,
      models: distinctModels,
      mixed_models: mixed,
      ...summary,
    });

    if (!mixed && distinctModels.length === 1) {
      if (modelRows === summary.denominators.receipt_rows && modelRows > 0) {
        const modelId = distinctModels[0]!;
        let acc = byModelAcc.get(modelId);
        if (!acc) {
          acc = { providers: new Set(), slots: [], stats: [], decisions: 0, modelRows: 0 };
          byModelAcc.set(modelId, acc);
        }
        for (const m of slotModels) acc.providers.add(m.provider);
        acc.slots.push(slot);
        acc.stats.push(...slotStats);
        acc.decisions += decisions;
        acc.modelRows += modelRows;
      } else if (summary.denominators.receipt_rows > 0) {
        partialModelSlots.push(slot);
      }
    }
  }

  const byModel: ModelReliability[] = [...byModelAcc.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([modelId, acc]) => ({
      model_resolved: modelId,
      providers: [...acc.providers].sort(),
      slots: acc.slots,
      ...summarizeBuckets(acc.stats, acc.decisions, acc.modelRows, acc.slots.length <= 1),
    }));

  const overall = summarizeBuckets(input.stats, totalDecisions, totalModelRows, sortedSlots.length <= 1);

  return {
    since_hours: input.sinceHours,
    overall,
    by_slot: bySlot,
    by_model: byModel,
    mixed_model_slots: mixedModelSlots,
    partial_model_slots: partialModelSlots,
  };
}

/**
 * Read decider reliability over the requested window using ONLY existing
 * decide-store aggregates (zero new SQL, zero Rust store changes).
 */
export async function readDeciderReliability(
  engine: BrainEngine,
  opts: { slot?: DecideSlot; sinceHours: number },
): Promise<DeciderReliabilityReport> {
  const [stats, allUsage, allResolved] = await Promise.all([
    receiptStats(engine, { slot: opts.slot, sinceHours: opts.sinceHours }),
    slotUsage(engine, opts.sinceHours),
    recentResolvedModels(engine, opts.sinceHours),
  ]);
  const usage = opts.slot ? allUsage.filter((u) => u.slot === opts.slot) : allUsage;
  const resolvedModels = opts.slot ? allResolved.filter((m) => m.slot === opts.slot) : allResolved;
  return aggregateDeciderReliability({
    sinceHours: opts.sinceHours,
    stats,
    usage,
    resolvedModels,
  });
}

function fmtPct(rate: number | null): string {
  return rate === null ? 'n/a' : `${(rate * 100).toFixed(1)}%`;
}

export function formatDeciderReliabilityText(report: DeciderReliabilityReport): string {
  if (report.overall.denominators.receipt_rows === 0) {
    return `No receipts in the last ${report.since_hours} h.`;
  }
  const lines: string[] = [
    `Decider reliability, last ${report.since_hours} h (rates over receipt_rows; decisions & model_rows shown separately; quantiles verbatim per bucket):`,
  ];
  for (const s of report.by_slot) {
    const d = s.denominators;
    const modelNote = s.mixed_models
      ? ` [mixed models: ${s.models.join(', ')}]`
      : s.models.length === 1
        ? ` [${s.models[0]}]`
        : '';
    lines.push(
      `  ${s.slot}${modelNote}: rows=${d.receipt_rows} slot_decisions=${d.slot_decisions} model_rows=${d.model_rows} ok=${fmtPct(s.ok_rate)} incomplete=${fmtPct(s.incomplete_rate)} timeout=${fmtPct(s.timeout_rate)} malformed=${fmtPct(s.malformed_rate)} fallback=${fmtPct(s.fallback_rate)}`,
    );
  }
  if (report.by_model.length > 0) {
    lines.push('By resolved model (single-model slots only):');
    for (const m of report.by_model) {
      const d = m.denominators;
      lines.push(
        `  ${m.model_resolved} (${m.slots.join(', ')}): rows=${d.receipt_rows} slot_decisions=${d.slot_decisions} model_rows=${d.model_rows} ok=${fmtPct(m.ok_rate)} incomplete=${fmtPct(m.incomplete_rate)} timeout=${fmtPct(m.timeout_rate)} malformed=${fmtPct(m.malformed_rate)} fallback=${fmtPct(m.fallback_rate)}`,
      );
    }
  }
  if (report.mixed_model_slots.length > 0) {
    lines.push(`Mixed-model slots excluded from by_model: ${report.mixed_model_slots.join(', ')}`);
  }
  return lines.join('\n');
}
