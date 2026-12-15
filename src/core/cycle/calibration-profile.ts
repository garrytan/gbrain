/**
 * v0.36.1.0 (T6) — calibration_profile cycle phase.
 *
 * Aggregates the resolved takes subset into a calibration profile per holder:
 *  - quantitative: TakesScorecard (Brier, accuracy, partial_rate, per-domain)
 *  - qualitative: 2-4 narrative pattern statements via the voice gate
 *  - bias tags: short kebab-case labels (e.g. 'over-confident-geography')
 *    used by E3 (calibration-aware contradictions) and E7 (real-time nudges)
 *
 * grade_completion (F1):
 *   When grade_takes aborts mid-cycle on budget cap, this phase still runs
 *   but tags the profile row with `grade_completion: REAL` (fraction of
 *   eligible-and-old-enough takes the grade phase processed). Dashboard
 *   surfaces "60% graded" badge when < 0.9. Default 1.0 (full completion).
 *
 * Voice gate (D11 / D24):
 *   Pattern statements pass through gateVoice() with mode='pattern_statement'.
 *   Two regeneration attempts, then fall back to a hand-written template.
 *   `voice_gate_passed` + `voice_gate_attempts` get recorded on the row for
 *   audit; failed-pass-but-template-OK rows surface to a review queue
 *   (lands in Lane C).
 *
 * Source-scope: BaseCyclePhase enforces sourceScopeOpts threading.
 * Profiles are per (source_id, holder) so a multi-source brain gets distinct
 * profiles per source for the same holder.
 */

import { BaseCyclePhase, effectivePhaseDeadlineMs, type ScopedReadOpts, type BasePhaseOpts } from './base-phase.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { resolveOwnerHolders } from '../owner-holder.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { chat as gatewayChat, getChatModel } from '../ai/gateway.ts';
import { withAIInvocationMeter } from '../ai/invocation-guard.ts';
import {
  BackgroundChatRefusedError,
  checkBackgroundChatSource,
  intersectBackgroundChatScope,
  listPermittedBackgroundChatSources,
  withBackgroundChatPreflight,
  type BackgroundChatSourceRef,
} from '../background-chat-policy.ts';
import { gateVoice, type VoiceGateGenerator, type VoiceGateJudge } from '../calibration/voice-gate.ts';
import { patternStatementTemplate, type PatternStatementSlots } from '../calibration/templates.ts';
// v0.41 T10 — domain widening. The aggregator module resolves the active
// pack's calibration_domains declarations into per-domain Brier+accuracy+
// extras scorecards stored in calibration_profiles.domain_scorecards JSONB.
import { aggregateDomainScorecards, type DomainScorecards } from '../calibration/domain-aggregators.ts';
import { GBrainError } from '../types.ts';
import type { OperationContext } from '../operations.ts';
import type { BrainEngine, TakesScorecard } from '../engine.ts';
import type { PhaseStatus, CyclePhase } from '../cycle.ts';

export const CALIBRATION_PROFILE_PROMPT_VERSION = 'v0.36.1.0-stub';

const PATTERN_STATEMENTS_PROMPT = `[v0.36.1.0-stub] You are summarizing a forecaster's track record so they
can see their patterns. Below is a JSON snapshot of how they performed —
per-domain scorecards over the resolved subset.

Write 2 to 4 short pattern statements, ONE per line. Each statement:
- Names a domain (e.g. "macro tech", "geography", "hiring decisions").
- States the direction (right / wrong / late / early / over-confident /
  under-calibrated).
- Includes ONE concrete number a reader can verify ("2 of 5 missed").
- Sounds like a smart friend recapping the record, not a doctor or HR.
- Under 25 words.

EXAMPLES of the voice we want:
- "You called early-stage tactics well — 8 of 10 held up."
- "Geography is your blind spot. High-conviction calls missed 4 of 6."
- "On macro tech you tend to be ~18 months early; calls land, just later."

DO NOT use phrases like "the data shows", "our analysis indicates", "Brier
score", or "conviction bucket". DO NOT preach. Be plain.

Output the 2-4 pattern statements only, one per line. No numbering, no
prose around them.

SCORECARD:
{SCORECARD_JSON}
`;

const BIAS_TAGS_PROMPT = `Based on the pattern statements below, emit 1-4
kebab-case bias tags. Each tag combines an axis (over-confident,
under-confident, early, late, hedged-correctly) with a domain
(tactics, macro, geography, hiring, market-timing, founder-behavior,
ai, other).

Examples: "over-confident-geography", "late-on-macro-tech",
"hedged-correctly-on-hiring".

Output ONLY a JSON array of strings. No prose. If no clear bias pattern
emerges, return [].

PATTERN STATEMENTS:
{PATTERNS_BULLETS}
`;

/** Generator function for pattern statements (test seam). */
export type PatternStatementsGenerator = (input: {
  scorecard: TakesScorecard;
  holder: string;
  attempt: number;
  feedback?: string;
  /** Provider-prefixed model the phase resolved; drives the generator's chat call. */
  modelHint?: string;
}) => Promise<string[]>;

/** Generator function for bias tags (test seam). */
export type BiasTagsGenerator = (patterns: string[]) => Promise<string[]>;

export interface CalibrationProfileOpts extends BasePhaseOpts {
  /** Holder to generate the profile for. Default resolves via resolveOwnerHolder (config emotional_weight.user_holder, else 'self'). */
  holder?: string;
  /** Inject the patterns generator (tests). */
  patternsGenerator?: PatternStatementsGenerator;
  /** Inject the bias-tags generator (tests). */
  biasTagsGenerator?: BiasTagsGenerator;
  /** Inject the voice gate judge (tests). */
  voiceGateJudge?: VoiceGateJudge;
  /** grade_completion from grade_takes phase that ran in the same cycle. Default 1.0. */
  gradeCompletion?: number;
  /** Override prompt version (tests). */
  promptVersion?: string;
  /** Override model id; default Sonnet. */
  model?: string;
}

export interface CalibrationProfileResult {
  profile_written: boolean;
  voice_gate_passed: boolean;
  voice_gate_attempts: number;
  pattern_statements: string[];
  active_bias_tags: string[];
  total_resolved: number;
  brier: number | null;
  warnings: string[];
}

/** Production patterns generator — calls Sonnet with the SCORECARD_JSON prompt. */
export async function defaultPatternsGenerator(input: {
  scorecard: TakesScorecard;
  holder: string;
  attempt: number;
  feedback?: string;
  modelHint?: string;
}): Promise<string[]> {
  const prompt = PATTERN_STATEMENTS_PROMPT.replace(
    '{SCORECARD_JSON}',
    JSON.stringify({ holder: input.holder, ...input.scorecard }, null, 2),
  );
  const feedbackSuffix = input.feedback
    ? `\n\nPrior attempt was rejected for: ${input.feedback}. Try again, more conversational.`
    : '';
  const result = await gatewayChat({
    messages: [{ role: 'user', content: prompt + feedbackSuffix }],
    ...(input.modelHint ? { model: input.modelHint } : {}),
    maxTokens: 500,
  });
  return parsePatternStatementsOutput(result.text);
}

/** Production bias-tags generator. */
export async function defaultBiasTagsGenerator(patterns: string[]): Promise<string[]> {
  if (patterns.length === 0) return [];
  const prompt = BIAS_TAGS_PROMPT.replace(
    '{PATTERNS_BULLETS}',
    patterns.map(p => `- ${p}`).join('\n'),
  );
  const result = await gatewayChat({
    messages: [{ role: 'user', content: prompt }],
    maxTokens: 200,
  });
  return parseBiasTagsOutput(result.text);
}

/** Parse a newline-separated pattern-statement block. */
export function parsePatternStatementsOutput(raw: string): string[] {
  if (!raw || raw.trim().length === 0) return [];
  const lines = raw
    .split('\n')
    .map(l => l.trim())
    // Strip leading numbering/bullets the LLM may emit despite the prompt.
    .map(l => l.replace(/^[-*•]\s+|^\d+[.)]\s+/, ''))
    .filter(l => l.length > 0 && l.length <= 200);
  return lines.slice(0, 4);
}

/** Parse a JSON-array bias-tags block, tolerant of fence wrapping. */
export function parseBiasTagsOutput(raw: string): string[] {
  if (!raw || raw.trim().length === 0) return [];
  let text = raw.trim();
  const fenced = text.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/);
  if (fenced) text = (fenced[1] ?? '').trim();
  const firstArr = text.indexOf('[');
  if (firstArr === -1) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(firstArr));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((t): t is string => typeof t === 'string')
    .map(t => t.trim().toLowerCase())
    .filter(t => /^[a-z]+(?:-[a-z0-9]+)*$/.test(t))
    .slice(0, 4);
}

/** Pick the "loudest" pattern slot for the template fallback. */
function pickFallbackSlots(scorecard: TakesScorecard): PatternStatementSlots {
  if (!scorecard || scorecard.resolved === 0) {
    return { domain: 'overall', nRight: 0, nWrong: 0 };
  }
  const direction = scorecard.brier !== null && scorecard.brier > 0.25 ? 'over-confident' : 'mostly right';
  return {
    domain: 'overall',
    nRight: scorecard.correct,
    nWrong: scorecard.incorrect,
    direction,
  };
}

async function buildColdStartCalibrationResult(
  engine: BrainEngine,
  opts: {
    holder: string;
    holders: string[];
    scope: ScopedReadOpts;
    scorecard: { total_bets: number; resolved: number; unresolvable_count?: number };
    result: CalibrationProfileResult;
    remote?: boolean;
  },
): Promise<{ summary: string; details: Record<string, unknown>; status: PhaseStatus }> {
  const { holder, holders, scope, scorecard, result, remote = false } = opts;
  const diagParams: unknown[] = [];
  let sourcePred = '';
  if (scope.sourceIds && scope.sourceIds.length > 0) {
    diagParams.push(scope.sourceIds);
    sourcePred = ` AND p.source_id = ANY($${diagParams.length}::text[])`;
  } else if (scope.sourceId) {
    diagParams.push(scope.sourceId);
    sourcePred = ` AND p.source_id = $${diagParams.length}`;
  }

  let ownerTotalTakes = scorecard.total_bets;
  let unresolvedBets = Math.max(0, scorecard.total_bets - scorecard.resolved - (scorecard.unresolvable_count ?? 0));
  let undatedBets = 0;
  try {
    const ownerParams = [...diagParams, holders.length > 1 ? holders : holder];
    const holderIdx = ownerParams.length;
    const holderPred = holders.length > 1 ? `t.holder = ANY($${holderIdx}::text[])` : `t.holder = $${holderIdx}`;
    const [row] = await engine.executeRaw<{ total: number; unresolved: number; undated: number }>(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE t.resolved_quality IS NULL)::int AS unresolved,
              COUNT(*) FILTER (WHERE t.resolved_quality IS NULL AND h.take_id IS NULL)::int AS undated
         FROM takes t
         JOIN pages p ON p.id = t.page_id
         LEFT JOIN take_horizons h ON h.take_id = t.id
        WHERE p.deleted_at IS NULL
          AND t.active = TRUE
          AND t.kind <> 'fact'
          AND ${holderPred}${sourcePred}`,
      ownerParams,
    );
    if (row) {
      ownerTotalTakes = Math.max(ownerTotalTakes, Number(row.total ?? 0));
      unresolvedBets = Number(row.unresolved ?? 0);
      undatedBets = Number(row.undated ?? 0);
    }
  } catch (err) {
    // silent-read-ok: pre-horizon schema lacks take_horizons; keep scorecard counts and rethrow real errors
    rethrowCapabilityRefusal(err);
    if (!isMissingSchemaObject(err, 'table', ['take_horizons', 'takes', 'pages'])) throw err;
  }

  if (ownerTotalTakes > 0 || scorecard.resolved > 0) {
    const undatedNote = undatedBets > 0 ? `, including ${undatedBets} undated` : '';
    return {
      summary:
        `calibration_profile: holder=${holder} has only ${scorecard.resolved} resolved takes (need >=5 for a profile; ` +
        `${unresolvedBets} unresolved take(s) remain${undatedNote} — resolve takes with \`gbrain takes resolve\` or \`gbrain takes grade\`)`,
      details: {
        ...result,
        skipped: 'insufficient_data',
        reason: 'unresolved_bets',
        total_bets: scorecard.total_bets,
        total_takes: ownerTotalTakes,
        unresolved_bets: unresolvedBets,
        undated_bets: undatedBets,
        matched_holders: holders,
      },
      status: 'ok',
    };
  }

  let existingHolders: Array<{ holder: string; total: number; resolved: number }> = [];
  if (!remote) {
    try {
      existingHolders = (await engine.executeRaw<{ holder: string; total: number; resolved: number }>(
        `SELECT t.holder,
                COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE t.resolved_quality IN ('correct','incorrect','partial'))::int AS resolved
           FROM takes t
           JOIN pages p ON p.id = t.page_id
          WHERE p.deleted_at IS NULL AND t.active = TRUE AND t.kind <> 'fact'${sourcePred}
          GROUP BY t.holder
          ORDER BY resolved DESC, total DESC, t.holder ASC
          LIMIT 5`,
        diagParams,
      )).map(r => ({ holder: r.holder, total: Number(r.total), resolved: Number(r.resolved) }));
    } catch (err) {
      // silent-read-ok: pre-takes schema falls back to neutral no_takes summary; real errors rethrow
      rethrowCapabilityRefusal(err);
      if (!isMissingSchemaObject(err, 'table', ['takes', 'pages'])) throw err;
    }
  }
  if (existingHolders.length > 0) {
    const listed = existingHolders.map(h => `${h.holder} (${h.resolved} resolved / ${h.total} total)`).join(', ');
    return {
      summary:
        `calibration_profile: holder=${holder} has only ${scorecard.resolved} resolved takes (need >=5 for a profile; ` +
        `no takes found for ${holders.join(', ')} — unmapped holder? Existing take holders: ${listed}. ` +
        `Set \`gbrain config set emotional_weight.user_holder <holder>\` or pass \`--holder <holder>\`)`,
      details: {
        ...result,
        skipped: 'insufficient_data',
        reason: 'unmapped_holder',
        existing_holders: existingHolders,
        matched_holders: holders,
      },
      status: 'ok',
    };
  }
  return {
    summary: `calibration_profile: holder=${holder} has only ${scorecard.resolved} resolved takes (need >=5 for a profile; brain has no active takes yet)`,
    details: {
      ...result,
      skipped: 'insufficient_data',
      reason: 'no_takes',
      matched_holders: holders,
    },
    status: 'ok',
  };
}

class CalibrationProfilePhase extends BaseCyclePhase {
  readonly name = 'calibration_profile' as CyclePhase;
  protected readonly budgetUsdKey = 'cycle.calibration_profile.budget_usd';
  protected readonly budgetUsdDefault = 0.5;

  protected override mapErrorCode(err: unknown): string {
    if (err instanceof GBrainError) return err.problem;
    if (err instanceof Error) {
      if (err.message.includes('voice_gate')) return 'CALIBRATION_VOICE_GATE_EXHAUSTED';
    }
    return 'CALIBRATION_PROFILE_UNKNOWN';
  }

  protected async process(
    engine: BrainEngine,
    scope: ScopedReadOpts,
    ctx: OperationContext,
    opts: CalibrationProfileOpts,
  ): Promise<{ summary: string; details: Record<string, unknown>; status?: PhaseStatus }> {
    const permitted = await listPermittedBackgroundChatSources(engine);
    if (!permitted.ok) {
      return {
        summary: `calibration_profile: skipped — source policy lookup failed (${permitted.error})`,
        details: { profile_written: false, reason: 'source_policy_lookup_failed', error: permitted.error },
        status: 'skipped',
      };
    }
    const effective = intersectBackgroundChatScope(scope, permitted.sourceIds);
    if (effective.empty) {
      return {
        summary: 'calibration_profile: skipped — all scoped sources have background_chat withheld',
        details: { profile_written: false, reason: 'source_background_chat_off', withheld_sources: effective.withheldIds },
        status: 'skipped',
      };
    }
    const effectiveScope: ScopedReadOpts = scope.sourceId && effective.sourceIds.length === 1 && effective.sourceIds[0] === scope.sourceId
      ? { sourceId: scope.sourceId }
      : { sourceIds: effective.sourceIds };
    const resolvedOwner = await resolveOwnerHolders(engine, {
      override: opts.holder,
      configValue: await engine.getConfig('emotional_weight.user_holder'),
      remote: ctx.remote !== false,
      requireBackgroundChatPermitted: true,
    });
    const holder = resolvedOwner.canonical;
    const holders = resolvedOwner.holders;
    const promptVersion = opts.promptVersion ?? CALIBRATION_PROFILE_PROMPT_VERSION;
    // Follow the gateway's configured chat model, matching propose_takes
    // (v0.42.62) and grade_takes: previously the generator stayed pinned to
    // the TIER_DEFAULTS.reasoning constant, ignoring a configured
    // chat_model. getChatModel() is provider-prefixed, preserving the #2451
    // contract (a bare id fed back into gateway.chat() throws), and its
    // default IS 'anthropic:claude-sonnet-4-6' — identical to the old
    // constant — so stock installs are unchanged.
    const modelId = opts.model ?? getChatModel();
    const gradeCompletion = opts.gradeCompletion ?? 1.0;
    const patternsGenerator = opts.patternsGenerator ?? defaultPatternsGenerator;
    const biasTagsGenerator = opts.biasTagsGenerator ?? defaultBiasTagsGenerator;

    const result: CalibrationProfileResult = {
      profile_written: false,
      voice_gate_passed: false,
      voice_gate_attempts: 0,
      pattern_statements: [],
      active_bias_tags: [],
      total_resolved: 0,
      brier: null,
      warnings: [],
    };

    // gbrain#4168: this phase runs last in the calibration trio and makes
    // 1-2 LLM calls with no interior loop to break out of — so the deadline
    // check is a pre-flight gate: if the job budget is already inside the
    // reserve, skip cleanly (the next cycle regenerates from fresher data
    // anyway) instead of starting an LLM call the worker will kill mid-write.
    const remainingMs = effectivePhaseDeadlineMs(
      Number.MAX_SAFE_INTEGER,
      opts.deadlineAtMs,
      Date.now(),
    );
    if (remainingMs <= 0) {
      return {
        summary: 'calibration_profile: skipped — job deadline inside the reserve window',
        details: { ...result, deadline_hit: true },
        status: 'warn',
      };
    }

    // Load the holder's scorecard (aggregating owner aliases when resolving owner).
    const scorecard = holders.length > 1
      ? await engine.getScorecard({ ...effectiveScope }, holders)
      : await engine.getScorecard({ ...effectiveScope, holder }, undefined);
    result.total_resolved = scorecard.resolved;
    result.brier = scorecard.brier;

    // Cold-brain branch: distinguish unresolved/undated takes from an unmapped holder.
    if (scorecard.resolved < 5) {
      return buildColdStartCalibrationResult(engine, { holder, holders, scope: effectiveScope, scorecard, result, remote: ctx.remote !== false });
    }

    // The profile is a function of the scorecard and the model: when neither
    // changed since the latest stored profile, there is nothing to buy (a new
    // prompt takes effect at the next scorecard change). REAL columns are
    // compared against the scorecard rounded the same way.
    const sourceId = scope.sourceId ?? 'default';
    const [latest] = await engine.executeRaw<{ unchanged: boolean }>(
      `SELECT COALESCE(total_resolved = $3 AND brier IS NOT DISTINCT FROM $4::real AND accuracy IS NOT DISTINCT FROM $5::real
                AND partial_rate IS NOT DISTINCT FROM $6::real AND model_id = $7, false) AS unchanged
         FROM calibration_profiles WHERE source_id = $1 AND holder = $2
        ORDER BY generated_at DESC, id DESC LIMIT 1`,
      [sourceId, holder, scorecard.resolved, scorecard.brier, scorecard.accuracy, scorecard.partial_rate, modelId],
    );
    if (latest?.unchanged) {
      return {
        summary: `calibration_profile: holder=${holder} unchanged since the latest profile (${scorecard.resolved} resolved, same scorecard and model); no model call`,
        details: { ...result, skipped: 'unchanged_scorecard' },
        status: 'ok',
      };
    }

    // Generate pattern statements via the voice gate.
    const generate: VoiceGateGenerator = async ({ attempt, feedback }) => {
      const lines = await patternsGenerator({
        scorecard,
        holder,
        attempt,
        // The same resolved string that is persisted to model_id drives the
        // generator's chat call — the phase can't record a model it didn't run.
        modelHint: modelId,
        ...(feedback !== undefined ? { feedback } : {}),
      });
      return lines.join('\n');
    };

    const provenanceIds = [...new Set([...effective.sourceIds, ...(resolvedOwner.ownerEntitySourceId ? [resolvedOwner.ownerEntitySourceId] : [])])];
    const provenanceRefs: BackgroundChatSourceRef[] = [];
    for (const id of provenanceIds) {
      const verdict = await checkBackgroundChatSource(engine, id);
      if (!verdict.permitted) {
        return {
          summary: `calibration_profile: skipped — source ${id} has background_chat withheld (${verdict.reason})`,
          details: { ...result, reason: 'source_background_chat_off', source_id: id },
          status: 'skipped',
        };
      }
      provenanceRefs.push({ sourceId: id, expectedIncarnation: verdict.incarnation });
    }

    // Budget gate before invoking the LLM-driven gate.
    const budget = this.checkBudget({
      modelId,
      estimatedInputTokens: 800,
      maxOutputTokens: 500,
      label: `calibration_profile:${holder}`,
    });
    if (!budget.allowed) {
      result.warnings.push(`budget exhausted before profile generation (cap $${budget.budgetUsd.toFixed(2)})`);
      return {
        summary: `calibration_profile: skipped — budget exhausted`,
        details: { ...result, budget_exhausted: true },
        status: 'warn',
      };
    }

    let dispatchedCalls = 0;
    const trackedGenerate: typeof generate = async (...args) => {
      const out = await generate(...args);
      dispatchedCalls += 1;
      return out;
    };
    const gateInput: Parameters<typeof gateVoice<PatternStatementSlots>>[0] = {
      mode: 'pattern_statement',
      generate: trackedGenerate,
      templateFallback: {
        fn: patternStatementTemplate,
        slots: pickFallbackSlots(scorecard),
      },
    };
    if (opts.voiceGateJudge) gateInput.judge = opts.voiceGateJudge;
    let gated: Awaited<ReturnType<typeof gateVoice<PatternStatementSlots>>>;
    try {
      gated = await withAIInvocationMeter(
        (ev) => { if (ev.outcome !== 'refused') dispatchedCalls += 1; },
        () => withBackgroundChatPreflight(engine, provenanceRefs, () => gateVoice<PatternStatementSlots>(gateInput)),
      );
    } catch (err) {
      if (err instanceof BackgroundChatRefusedError) {
        if (dispatchedCalls === 0) {
          this.refundBudget(budget.estimatedCostUsd, `calibration_profile:${holder}`, 'source_background_chat_off');
        }
        return {
          summary: `calibration_profile: skipped — background_chat withheld mid-flight`,
          details: { ...result, reason: 'source_background_chat_off' },
          status: 'skipped',
        };
      }
      throw err;
    }

    result.voice_gate_passed = gated.passed;
    result.voice_gate_attempts = gated.attempts;

    // Split the final text into lines (the LLM emits multiple patterns on
    // separate lines; the template fallback is a single line).
    result.pattern_statements = gated.text
      .split('\n')
      .map(l => l.trim())
      .filter(l => l.length > 0);

    // Bias tags from the patterns. Best-effort; failure is non-fatal, except background_chat refusal skips write.
    try {
      result.active_bias_tags = await withBackgroundChatPreflight(engine, provenanceRefs, () => biasTagsGenerator(result.pattern_statements));
    } catch (err) {
      if (err instanceof BackgroundChatRefusedError) {
        return {
          summary: `calibration_profile: skipped — background_chat withheld before bias tagging`,
          details: { ...result, reason: 'source_background_chat_off' },
          status: 'skipped',
        };
      }
      result.warnings.push(`bias_tags_generator failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Write the profile row.
    // v0.41 T10 — domain_scorecards widening (replaces v0.36.1.0 `{}`
    // placeholder). Resolve the active pack's calibration_domains
    // declarations and run each one's aggregator. Per-domain fail-soft:
    // a malformed domain or missing page_type produces a {n:0, error}
    // entry rather than crashing the whole phase. When no pack is
    // active or the active pack declares no calibration_domains, the
    // JSONB stays {} (byte-identical to v0.36.1.0 — R1 IRON RULE).
    let domainScorecards: DomainScorecards = {};
    try {
      const { loadActivePack } = await import('../schema-pack/load-active.ts');
      const { loadConfig } = await import('../config.ts');
      const cfg = loadConfig();
      const resolved = await loadActivePack({ cfg, remote: false });
      const domains = resolved.manifest.calibration_domains ?? [];
      if (domains.length > 0) {
        domainScorecards = await aggregateDomainScorecards(
          engine,
          holders,
          domains,
          sourceId,
        );
      }
    } catch (err) {
      // Pack resolution failed (e.g. registry not initialized, manifest
      // malformed). Don't crash calibration — log a warning and write the
      // empty {} scorecard. Matches the v0.36.1.0 baseline behavior so
      // R1 byte-identical regression survives the widening.
      result.warnings.push(
        `domain_scorecards_aggregation_failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    await engine.executeRaw(
      `INSERT INTO calibration_profiles (
         source_id, holder, generated_at, published,
         total_resolved, brier, accuracy, partial_rate, grade_completion,
         domain_scorecards, pattern_statements,
         voice_gate_passed, voice_gate_attempts,
         active_bias_tags, model_id, cost_usd, judge_model_agreement
       ) VALUES ($1, $2, now(), false,
                 $3, $4, $5, $6, $7,
                 $8::text::jsonb, $9::text[],
                 $10, $11,
                 $12::text[], $13, NULL, NULL)`,
      [
        sourceId,
        holder,
        scorecard.resolved,
        scorecard.brier,
        scorecard.accuracy,
        scorecard.partial_rate,
        gradeCompletion,
        // v0.41 T10 — domain_scorecards JSONB populated by the
        // domain-aggregators pass above. Empty {} when no active pack
        // declares calibration_domains (R1 byte-identical regression).
        JSON.stringify(domainScorecards),
        result.pattern_statements,
        result.voice_gate_passed,
        result.voice_gate_attempts,
        result.active_bias_tags,
        modelId,
      ],
    );
    result.profile_written = true;

    return {
      summary:
        `calibration_profile: holder=${holder} brier=${(scorecard.brier ?? 0).toFixed(2)} ` +
        `(${scorecard.resolved} resolved, ${result.pattern_statements.length} patterns, ` +
        `${result.active_bias_tags.length} bias tags, gate ${gated.passed ? 'passed' : 'fell back to template'})`,
      details: { ...result },
      status: 'ok',
    };
  }
}

export async function runPhaseCalibrationProfile(
  ctx: OperationContext,
  opts: CalibrationProfileOpts = {},
) {
  return new CalibrationProfilePhase().run(ctx, opts);
}

export const __testing = {
  CalibrationProfilePhase,
  parsePatternStatementsOutput,
  parseBiasTagsOutput,
  pickFallbackSlots,
};
