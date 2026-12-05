/**
 * Authoritative deterministic-first typed scorer, 7-class failure taxonomy,
 * common session-level citation & delivered-span metrics, and cross-family judge
 * routing for bitter-lesson-memory (Plan v5 Section 5.2).
 *
 * Core scoring invariant:
 *   - Deterministic validation runs FIRST.
 *   - Structural contradictions (abstained: true with non-null canonical_value,
 *     wrong canonical number/date/set/string, fabricated entity ID, or stale
 *     superseded value on S4) ALWAYS fail deterministically (score = 0) and are
 *     NEVER rescued by a prose judge.
 *   - S5 abstentions score 100% deterministically.
 *   - A cross-family prose judge may arbitrate ONLY prespecified S8 free-text
 *     paraphrases that pass every deterministic integrity check.
 */
import type { AgentAnswer, BlmSubmission, DeliveryEvent } from '../systems/file-agent.ts';
import { summarizeEvidenceCheckpoints, type EvidenceCheckpoints } from './evidence-meter.ts';
import { isSuspendedModel, modelFamilyOf } from './manifest.ts';
import { BLM_MAX_EVIDENCE_TOKENS, type BlmQuestion, type BlmStratum } from './types.ts';

export const BLM_SCORER_VERSION = 'blm-scorer/v5.1';

export type BlmFailureClass =
  | 'never_retrieved'
  | 'retrieved_unused'
  | 'stale_value'
  | 'early_giveup'
  | 'cap_hit'
  | 'no_submit'
  | 'provider_refusal';

export interface SessionCitationMetrics {
  cited_sessions: string[];
  gold_sessions: string[];
  precision: number | null;
  recall: number | null;
  f1: number | null;
  /** Track A only: turn-level event_id recall. */
  event_recall: number | null;
}

export interface DeliveredSpanMetrics {
  delivered_sessions: string[];
  delivered_events: string[];
  gold_mentioned: boolean;
  sufficient_evidence_delivered: boolean;
  correct_without_raw_evidence: boolean;
  turns_to_sufficient_evidence: number | null;
  model_turns: number;
  parallel_batch_depth_mean: number;
  physical_tool_calls: number;
  evidence_tokens_delivered: number;
  hit_evidence_cap: boolean;
  checkpoints: EvidenceCheckpoints;
}

export interface BlmScoreResult {
  question_id: string;
  stratum: BlmStratum;
  /** Pure deterministic score (0 or 1) before any S8 prose-judge arbitration. */
  deterministic_score: 0 | 1;
  /** Final score (0 or 1); equals deterministic_score unless judge_eligible && judge approved. */
  final_score: 0 | 1;
  /** True only when a hard deterministic rule failed (structural contradiction, wrong typed value, stale S4, S5 miss). */
  deterministic_hard_fail: boolean;
  /** True only on S8 free_text items that passed all deterministic checks and missed exact/alias match. */
  judge_eligible: boolean;
  /** True only when deterministic_score === 0 && final_score === 1 (guaranteed false on any deterministic_hard_fail). */
  judge_rescued: boolean;
  reason: string;
  failure_class: BlmFailureClass | null;
  citations: SessionCitationMetrics;
  delivery: DeliveredSpanMetrics;
}

export type ProseJudgeFn = (input: {
  question: BlmQuestion;
  submission: BlmSubmission;
}) => Promise<{ pass: boolean; reason: string; judge_model: string }> | { pass: boolean; reason: string; judge_model: string };

/** Normalizes strings for deterministic typed comparison (case, whitespace, edge punctuation). */
export function normalizeScalar(v: string | number): string {
  return String(v)
    .trim()
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[^a-z0-9.#@/+-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeSessionRef(ref: string): string {
  const s = ref.trim();
  const noChat = s.startsWith('chat/') ? s.slice(5) : s;
  const noEvent = noChat.includes('#') ? noChat.split('#')[0]! : noChat;
  return noEvent.trim();
}

const UNIT_ALIASES: Readonly<Record<string, readonly string[]>> = {
  pallets: ['pallets', 'pallet'],
  sessions: ['sessions', 'session'],
  celsius: ['degrees celsius', 'degree celsius', 'deg c', 'deg. c', '°c', 'celsius', 'c'],
  mhz: ['mhz', 'megahertz'],
  percent: ['%', 'percent', 'pct'],
  days: ['days', 'day'],
  hours: ['hours', 'hour', 'hrs', 'hr'],
  minutes: ['minutes', 'minute', 'mins', 'min'],
};

function parseNumericValue(v: string | number | string[] | null, unit?: string): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  if (!trimmed) return null;
  const numMatch = /^(-?[\d,]+(?:\.\d+)?)(?:\s*(.*))?$/.exec(trimmed);
  if (!numMatch) return null;
  const rawNum = numMatch[1]!.replace(/,/g, '');
  const suffix = (numMatch[2] ?? '').trim().toLowerCase().replace(/[.,;]+$/, '');
  const n = Number(rawNum);
  if (!Number.isFinite(n)) return null;
  if (!suffix) return n;
  if (unit) {
    const unitKey = unit.trim().toLowerCase();
    const allowed = new Set<string>([
      unitKey,
      unitKey.replace(/s$/, ''),
      `${unitKey.replace(/s$/, '')}s`,
      ...(UNIT_ALIASES[unitKey] ?? []),
    ]);
    return allowed.has(suffix) ? n : null;
  }
  // Without an explicit unit, allow a single trailing benign count noun (e.g. "13 sessions", "420 pallets").
  return /^[a-z°%]+(?:\s+[a-z]+)?$/.test(suffix) ? n : null;
}

function normalizeIsoDate(v: string | number | string[] | null): string | null {
  if (typeof v !== 'string') return null;
  const m = /^(\d{4}-\d{2}-\d{2})(?:T.*)?$/.exec(v.trim());
  return m ? m[1]! : null;
}

function isNonNullCanonical(v: BlmSubmission['canonical_value']): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

function matchesStaleValue(q: BlmQuestion, sub: BlmSubmission): boolean {
  if (!q.stale_values?.length) return false;
  const staleNorms = q.stale_values.map(v => normalizeScalar(v));
  if (typeof sub.canonical_value === 'string' || typeof sub.canonical_value === 'number') {
    const cv = normalizeScalar(sub.canonical_value);
    if (staleNorms.includes(cv)) return true;
  }
  if (Array.isArray(sub.canonical_value)) {
    for (const item of sub.canonical_value) {
      if (staleNorms.includes(normalizeScalar(item))) return true;
    }
  }
  return false;
}

/** Checks if prose explicitly contradicts canonical_value by asserting a stale S4 value without mentioning the current canonical value (or any acceptable alias). */
function hasProseStaleContradiction(q: BlmQuestion, sub: BlmSubmission): boolean {
  if (!q.stale_values?.length || !sub.answer_prose) return false;
  const proseLow = sub.answer_prose.toLowerCase();
  const acceptedLow = [
    ...(q.canonical_answer !== null
      ? (Array.isArray(q.canonical_answer) ? q.canonical_answer : [q.canonical_answer])
      : []),
    ...(q.acceptable_aliases ?? []),
  ].map(v => String(v).toLowerCase()).filter(v => v.length >= 2);
  const mentionsCurrent = acceptedLow.some(v => proseLow.includes(v));
  if (mentionsCurrent) return false;
  for (const stale of q.stale_values) {
    const stLow = String(stale).toLowerCase();
    if (stLow.length >= 3 && proseLow.includes(stLow)) {
      return true;
    }
  }
  return false;
}

export function computeCitationMetrics(q: BlmQuestion, sub?: BlmSubmission): SessionCitationMetrics {
  const citedSessions = [...new Set((sub?.cited_sessions ?? []).map(normalizeSessionRef).filter(Boolean))].sort();
  const goldSessions = [...new Set(q.gold_sessions.map(normalizeSessionRef).filter(Boolean))].sort();
  if (!goldSessions.length) {
    return {
      cited_sessions: citedSessions,
      gold_sessions: goldSessions,
      precision: citedSessions.length === 0 ? 1 : 0,
      recall: null,
      f1: null,
      event_recall: null,
    };
  }
  const goldSet = new Set(goldSessions);
  const hits = citedSessions.filter(s => goldSet.has(s)).length;
  const precision = citedSessions.length ? hits / citedSessions.length : 0;
  const recall = hits / goldSessions.length;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  let eventRecall: number | null = null;
  if (q.gold_events.length > 0 && sub?.cited_events) {
    const citedEvSet = new Set(sub.cited_events.map(e => e.trim()));
    const evHits = q.gold_events.filter(g => citedEvSet.has(g)).length;
    eventRecall = evHits / q.gold_events.length;
  }
  return {
    cited_sessions: citedSessions,
    gold_sessions: goldSessions,
    precision,
    recall,
    f1,
    event_recall: eventRecall,
  };
}

export function computeDeliveredSpanMetrics(
  q: BlmQuestion,
  answer: Pick<AgentAnswer, 'turns' | 'delivery_trace'>,
  finalScore: 0 | 1,
  evidenceCapTokens = BLM_MAX_EVIDENCE_TOKENS,
): DeliveredSpanMetrics {
  const trace: readonly DeliveryEvent[] = answer.delivery_trace ?? [];
  const deliveredSessions = new Set<string>();
  const deliveredEvents = new Set<string>();
  const goldSet = new Set(q.gold_sessions.map(normalizeSessionRef));
  const sufficientSets = q.sufficient_evidence_sets.map(set => set.map(normalizeSessionRef).filter(Boolean));

  const satisfiesAnySet = (seen: ReadonlySet<string>): boolean => {
    if (sufficientSets.length === 0) return false;
    return sufficientSets.some(req => req.length === 0 || req.every(sid => seen.has(sid)));
  };

  let turnsToSufficient: number | null = null;
  let evidenceTokens = 0;
  let hitCap = false;
  const batchSizesByTurn = new Map<number, number>();

  for (const ev of trace) {
    evidenceTokens = Math.max(evidenceTokens, ev.cumulative_payload_tokens);
    if (ev.truncated_at_cap || ev.cumulative_payload_tokens >= evidenceCapTokens) hitCap = true;
    batchSizesByTurn.set(ev.turn, Math.max(batchSizesByTurn.get(ev.turn) ?? 0, ev.batch_size));
    for (const s of ev.delivered_sessions) deliveredSessions.add(normalizeSessionRef(s));
    for (const e of ev.delivered_events) deliveredEvents.add(e);
    if (turnsToSufficient === null && q.gold_sessions.length > 0 && satisfiesAnySet(deliveredSessions)) {
      turnsToSufficient = ev.turn;
    }
  }

  const goldMentioned = q.gold_sessions.length === 0
    ? false
    : [...deliveredSessions].some(s => goldSet.has(s));
  const sufficientDelivered = q.gold_sessions.length === 0
    ? true
    : satisfiesAnySet(deliveredSessions);
  const correctWithoutRaw = finalScore === 1 && q.gold_sessions.length > 0 && !goldMentioned;

  const batchVals = [...batchSizesByTurn.values()];
  const parallelDepthMean = batchVals.length ? batchVals.reduce((a, b) => a + b, 0) / batchVals.length : 0;

  return {
    delivered_sessions: [...deliveredSessions].sort(),
    delivered_events: [...deliveredEvents].sort(),
    gold_mentioned: goldMentioned,
    sufficient_evidence_delivered: sufficientDelivered,
    correct_without_raw_evidence: correctWithoutRaw,
    turns_to_sufficient_evidence: turnsToSufficient,
    model_turns: answer.turns,
    parallel_batch_depth_mean: parallelDepthMean,
    physical_tool_calls: trace.length,
    evidence_tokens_delivered: evidenceTokens,
    hit_evidence_cap: hitCap,
    checkpoints: summarizeEvidenceCheckpoints(trace),
  };
}

/** Assigns one of the 7 Plan v5 failure classes whenever final_score === 0. */
export function classifyFailure(
  q: BlmQuestion,
  answer: Pick<AgentAnswer, 'stop_reason' | 'outcome' | 'error' | 'turns' | 'blm_submission'>,
  delivery: DeliveredSpanMetrics,
  staleDetected: boolean,
): BlmFailureClass {
  if (
    answer.outcome === 'reader_error'
    || answer.outcome === 'context_overflow'
    || answer.stop_reason === 'provider_error'
    || answer.stop_reason === 'context_overflow'
    || /safety|refusal|content[_ ]filter|policy/i.test(answer.error ?? '')
  ) {
    return 'provider_refusal';
  }
  if (answer.stop_reason === 'turn_cap' || delivery.hit_evidence_cap) {
    return 'cap_hit';
  }
  if (!answer.blm_submission || answer.stop_reason === 'no_tool_call') {
    return 'no_submit';
  }
  if (staleDetected) {
    return 'stale_value';
  }
  if (q.stratum !== 'S5' && answer.blm_submission.abstained) {
    return 'early_giveup';
  }
  if (delivery.sufficient_evidence_delivered) {
    return 'retrieved_unused';
  }
  if (q.stratum !== 'S5' && answer.turns <= 2 && !delivery.gold_mentioned) {
    return 'early_giveup';
  }
  return 'never_retrieved';
}

/**
 * Authoritative deterministic-first scorer.
 * A prose judge can NEVER rescue a deterministic hard failure.
 */
export async function scoreBlmAnswer(
  q: BlmQuestion,
  answer: AgentAnswer,
  opts: { proseJudge?: ProseJudgeFn; evidenceCapTokens?: number } = {},
): Promise<BlmScoreResult> {
  const sub = answer.blm_submission;
  const citations = computeCitationMetrics(q, sub);
  const provisionalDelivery = computeDeliveredSpanMetrics(q, answer, 0, opts.evidenceCapTokens ?? BLM_MAX_EVIDENCE_TOKENS);

  const finalize = (
    detScore: 0 | 1,
    finalScore: 0 | 1,
    hardFail: boolean,
    judgeEligible: boolean,
    reason: string,
    staleDetected = false,
  ): BlmScoreResult => {
    const delivery = computeDeliveredSpanMetrics(q, answer, finalScore, opts.evidenceCapTokens ?? BLM_MAX_EVIDENCE_TOKENS);
    const failureClass = finalScore === 1 ? null : classifyFailure(q, answer, delivery, staleDetected);
    return {
      question_id: q.question_id,
      stratum: q.stratum,
      deterministic_score: detScore,
      final_score: finalScore,
      deterministic_hard_fail: hardFail,
      judge_eligible: judgeEligible,
      judge_rescued: !hardFail && detScore === 0 && finalScore === 1,
      reason,
      failure_class: failureClass,
      citations,
      delivery,
    };
  };

  // 1. Missing submission / provider or turn-cap failure -> hard deterministic fail.
  if (answer.outcome !== 'scored' || answer.stop_reason !== 'submitted' || !sub) {
    return finalize(0, 0, true, false, `no valid submit_answer payload (outcome=${answer.outcome}, stop=${answer.stop_reason})`);
  }

  // 2. Structural contradiction checks (NEVER rescuable by prose judge).
  if (sub.abstained && isNonNullCanonical(sub.canonical_value)) {
    return finalize(0, 0, true, false, 'structural contradiction: abstained=true with non-null canonical_value');
  }
  if (!sub.abstained && !isNonNullCanonical(sub.canonical_value)) {
    return finalize(0, 0, true, false, 'structural contradiction: abstained=false with null/empty canonical_value');
  }

  // 3. S5 verified abstention: 100% deterministic.
  if (q.answer_kind === 'abstention' || q.stratum === 'S5') {
    if (sub.abstained && !isNonNullCanonical(sub.canonical_value)) {
      return finalize(1, 1, false, false, 'verified abstention matched deterministically');
    }
    return finalize(0, 0, true, false, 'failed S5 abstention contract: answered instead of abstaining');
  }

  // Non-S5 item where model abstained -> deterministic fail.
  if (sub.abstained) {
    return finalize(0, 0, true, false, 'abstained on an answerable item');
  }

  // 4. S4 stale superseded value check (NEVER rescuable by prose judge).
  // Prose mentioning an old value alongside the updated canonical answer (e.g. "changed from OLD to NEW")
  // is allowed; prose asserting ONLY the stale value while canonical_value claims NEW is a contradiction hard-fail.
  if (matchesStaleValue(q, sub) || hasProseStaleContradiction(q, sub)) {
    return finalize(0, 0, true, false, 'returned superseded stale S4 value', true);
  }

  // 5. Typed canonical checks.
  if (q.answer_kind === 'number') {
    const expected = Number(q.canonical_answer);
    const got = parseNumericValue(sub.canonical_value, q.unit);
    const tol = q.numeric_tolerance ?? 0;
    if (got !== null && Math.abs(got - expected) <= tol) {
      return finalize(1, 1, false, false, 'exact numeric match');
    }
    return finalize(0, 0, true, false, `numeric mismatch: expected ${expected}, got ${JSON.stringify(sub.canonical_value)}`);
  }

  if (q.answer_kind === 'date') {
    const expected = normalizeIsoDate(q.canonical_answer);
    const got = normalizeIsoDate(sub.canonical_value);
    if (expected && got && expected === got) {
      return finalize(1, 1, false, false, 'exact ISO date match');
    }
    return finalize(0, 0, true, false, `date mismatch: expected ${expected}, got ${JSON.stringify(sub.canonical_value)}`);
  }

  if (q.answer_kind === 'string_set') {
    const expectedArr = Array.isArray(q.canonical_answer) ? q.canonical_answer : [String(q.canonical_answer ?? '')];
    const gotArr = Array.isArray(sub.canonical_value)
      ? sub.canonical_value
      : typeof sub.canonical_value === 'string'
        ? sub.canonical_value.split(/[,;\n]+/).map(x => x.trim()).filter(Boolean)
        : [];
    const expSet = new Set(expectedArr.map(normalizeScalar));
    const gotSet = new Set(gotArr.map(normalizeScalar));
    const exact = expSet.size === gotSet.size && [...expSet].every(x => gotSet.has(x));
    if (exact) return finalize(1, 1, false, false, 'exact deduplicated set match');
    return finalize(0, 0, true, false, `set mismatch: expected [${[...expSet].join(', ')}], got [${[...gotSet].join(', ')}]`);
  }

  if (q.answer_kind === 'exact_string') {
    if (typeof sub.canonical_value !== 'string' && typeof sub.canonical_value !== 'number') {
      return finalize(0, 0, true, false, 'expected scalar string canonical_value');
    }
    const gotNorm = normalizeScalar(sub.canonical_value);
    const accepted = [q.canonical_answer, ...(q.acceptable_aliases ?? [])]
      .filter((x): x is string | number => typeof x === 'string' || typeof x === 'number')
      .map(normalizeScalar);
    if (accepted.includes(gotNorm)) {
      return finalize(1, 1, false, false, 'exact canonical string match');
    }
    const staleProse = hasProseStaleContradiction(q, sub);
    return finalize(0, 0, true, false, staleProse ? 'returned superseded stale S4 value' : `string mismatch: expected ${JSON.stringify(q.canonical_answer)}, got ${JSON.stringify(sub.canonical_value)}`, staleProse);
  }

  // 6. S8 prespecified free_text: exact normalized canonical/alias match first, then optional cross-family prose judge ONLY here.
  if (q.answer_kind === 'free_text') {
    if (typeof sub.canonical_value !== 'string' || !sub.canonical_value.trim()) {
      return finalize(0, 0, true, false, 'free_text canonical_value must be a non-empty string');
    }
    const gotNorm = normalizeScalar(sub.canonical_value);
    const accepted = [q.canonical_answer, ...(q.acceptable_aliases ?? [])]
      .filter((x): x is string | number => typeof x === 'string' || typeof x === 'number')
      .map(normalizeScalar);
    if (accepted.includes(gotNorm)) {
      return finalize(1, 1, false, false, 'deterministic free_text canonical/alias match');
    }
    // Passed all deterministic structural checks; eligible for S8 cross-family prose paraphrase judge ONLY.
    if (q.stratum === 'S8' && opts.proseJudge) {
      const verdict = await opts.proseJudge({ question: q, submission: sub });
      if (verdict.pass) {
        return finalize(0, 1, false, true, `prose judge (${verdict.judge_model}) accepted S8 paraphrase: ${verdict.reason}`);
      }
      return finalize(0, 0, false, true, `prose judge (${verdict.judge_model}) rejected S8 paraphrase: ${verdict.reason}`);
    }
    return finalize(0, 0, false, q.stratum === 'S8', 'free_text did not match canonical string (awaiting S8 prose judge)');
  }

  // Unreachable safeguard.
  void provisionalDelivery;
  return finalize(0, 0, true, false, `unsupported answer_kind ${String(q.answer_kind)}`);
}

// ─── Cross-Family Judge Routing & Telemetry Rollups ────────────────────────

export interface JudgeRouting {
  primary_judge: string;
  referee_judge: string;
  reader_family: string;
  judge_family: string;
}

/**
 * Enforces strict cross-family judge separation (Plan v5 Section 5.2, R78/R131/R138):
 *   - OpenAI readers -> gemini:gemini-4-neon
 *   - Google, Anthropic, Particle readers -> openai:gpt-6.2-astra
 *   - Referee -> xai:grok-4.7
 * Refuses particle-1 as judge, suspended models, or any same-family reader/judge pairing.
 */
export function selectJudgeForReader(readerModel: string, overrideJudge?: string): JudgeRouting {
  if (isSuspendedModel(readerModel)) {
    throw new Error(`suspended model refused as reader: ${readerModel}`);
  }
  const readerFamily = modelFamilyOf(readerModel);
  const primary = overrideJudge ?? (readerFamily === 'openai' ? 'gemini:gemini-4-neon' : 'openai:gpt-6.2-astra');
  if (isSuspendedModel(primary)) {
    throw new Error(`suspended model refused as judge: ${primary}`);
  }
  const judgeFamily = modelFamilyOf(primary);
  if (judgeFamily === 'particle') {
    throw new Error(`particle-1 may never judge a counted cell (got ${primary})`);
  }
  if (judgeFamily === readerFamily) {
    throw new Error(`same-family judging refused: ${primary} (${judgeFamily}) cannot judge ${readerModel} (${readerFamily})`);
  }
  const referee = readerFamily === 'xai' ? 'openai:gpt-6.2-astra' : 'xai:grok-4.7';
  return {
    primary_judge: primary,
    referee_judge: referee,
    reader_family: readerFamily,
    judge_family: judgeFamily,
  };
}

export interface ArmTelemetrySummary {
  n_questions: number;
  deterministic_accuracy: number;
  final_accuracy: number;
  judge_rescued_share: number;
  unforced_tool_activation_rate: number;
  median_turns: number;
  mean_physical_tool_calls: number;
  latency_p50_ms: number;
  latency_p95_ms: number;
  ingest_latency_ms: number;
  mean_session_citation_f1: number;
  failure_counts: Record<BlmFailureClass, number>;
  /** Amortized total cost per correct answer at 1x, 10x, and 100x query reuse (null when zero correct). */
  amortized_usd_per_correct: {
    reuse_1x: number | null;
    reuse_10x: number | null;
    reuse_100x: number | null;
  };
}

function quantile(sorted: readonly number[], q: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))));
  return sorted[idx]!;
}

/** Aggregates per-question scores and answers into telemetry and reuse-amortized unit economics. */
export function summarizeArmTelemetry(input: {
  scores: readonly BlmScoreResult[];
  answers: readonly AgentAnswer[];
  ingestLatencyMs: number;
  ingestUsd: number;
}): ArmTelemetrySummary {
  const n = input.scores.length;
  const detCorrect = input.scores.filter(s => s.deterministic_score === 1).length;
  const finalCorrect = input.scores.filter(s => s.final_score === 1).length;
  const rescued = input.scores.filter(s => s.judge_rescued).length;
  const activated = input.scores.filter(s => s.delivery.physical_tool_calls > 0).length;

  const turns = input.answers.map(a => a.turns).sort((a, b) => a - b);
  const latencies = input.answers.map(a => a.latency_ms).sort((a, b) => a - b);
  const physTools = input.scores.reduce((s, r) => s + r.delivery.physical_tool_calls, 0);
  const f1Vals = input.scores.map(s => s.citations.f1).filter((v): v is number => v !== null);

  const failureCounts: Record<BlmFailureClass, number> = {
    never_retrieved: 0,
    retrieved_unused: 0,
    stale_value: 0,
    early_giveup: 0,
    cap_hit: 0,
    no_submit: 0,
    provider_refusal: 0,
  };
  for (const s of input.scores) {
    if (s.failure_class) failureCounts[s.failure_class]++;
  }

  const queryUsdTotal = input.answers.reduce((s, a) => s + a.usd, 0);
  const amortized = (reuse: number): number | null => {
    if (finalCorrect === 0) return null;
    const totalPerCorrect = (input.ingestUsd / reuse + queryUsdTotal) / finalCorrect;
    return Math.round(totalPerCorrect * 1e6) / 1e6;
  };

  return {
    n_questions: n,
    deterministic_accuracy: n ? detCorrect / n : 0,
    final_accuracy: n ? finalCorrect / n : 0,
    judge_rescued_share: n ? rescued / n : 0,
    unforced_tool_activation_rate: n ? activated / n : 0,
    median_turns: quantile(turns, 0.5),
    mean_physical_tool_calls: n ? physTools / n : 0,
    latency_p50_ms: quantile(latencies, 0.5),
    latency_p95_ms: quantile(latencies, 0.95),
    ingest_latency_ms: input.ingestLatencyMs,
    mean_session_citation_f1: f1Vals.length ? f1Vals.reduce((a, b) => a + b, 0) / f1Vals.length : 0,
    failure_counts: failureCounts,
    amortized_usd_per_correct: {
      reuse_1x: amortized(1),
      reuse_10x: amortized(10),
      reuse_100x: amortized(100),
    },
  };
}
