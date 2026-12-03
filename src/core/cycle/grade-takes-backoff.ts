/**
 * Per-take parse-failure exponential backoff for grade_takes (#10938).
 *
 * Mirrors triage-backoff.ts (#6069): an unparseable judge reply is NEVER
 * cached in take_grade_cache (#3910), because that would freeze the take
 * behind a synthetic verdict indistinguishable from an evidence-based one.
 * Without a separate backoff record, however, autopilot-global-maintenance
 * retries the same failing take on every cycle forever.
 *
 * State lives in the internal DB config key `grade_takes.parse_backoff`
 * (zero schema migration, works across PGLite/Postgres/Rust, clearable via
 * `gbrain config unset grade_takes.parse_backoff`). Each entry is keyed by
 * take_id and bound to (evidence_sig, judge_model_id, prompt_version).
 * Backoff is 24h * 2^(attempt-1), capped at 7 days, and immediately bypasses
 * whenever the evidence, model, or prompt version changes.
 */
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';

export const GRADE_TAKES_PARSE_BACKOFF_KEY = 'grade_takes.parse_backoff';

const HOUR_MS = 3_600_000;
export const GRADE_TAKES_BACKOFF_BASE_MS = 24 * HOUR_MS;
export const GRADE_TAKES_BACKOFF_MAX_MS = 7 * 24 * HOUR_MS;
const RETENTION_AFTER_EXPIRY_MS = 30 * 24 * HOUR_MS;
const MAX_BACKOFF_ENTRIES = 500;

export interface GradeBackoffKey {
  takeId: number;
  evidenceSig: string;
  judgeModelId: string;
  promptVersion: string;
}

export interface GradeBackoffEntry {
  evidence_sig: string;
  judge_model_id: string;
  prompt_version: string;
  attempts: number;
  last_failed_at: string;
  backoff_until: string;
  stop_reason?: string;
  output_tokens?: number;
}

export function gradeBackoffMs(attempt: number): number {
  const n = Math.max(1, Math.floor(attempt));
  return Math.min(GRADE_TAKES_BACKOFF_BASE_MS * 2 ** (n - 1), GRADE_TAKES_BACKOFF_MAX_MS);
}

/**
 * Thrown by defaultJudge when the model's reply cannot be parsed into a
 * JudgeVerdict. Carries stopReason and outputTokens so truncated-at-cap
 * replies (stop_reason=length) are distinguishable from malformed JSON.
 */
export class JudgeParseError extends Error {
  readonly stopReason: string;
  readonly outputTokens: number;
  readonly reasoningTokens?: number;
  readonly responseChars: number;

  constructor(opts: {
    stopReason?: string | null;
    outputTokens?: number | null;
    reasoningTokens?: number | null;
    responseChars: number;
  }) {
    const stopReason = opts.stopReason && opts.stopReason.length > 0 ? opts.stopReason : 'unknown';
    const outputTokens = typeof opts.outputTokens === 'number' && Number.isFinite(opts.outputTokens)
      ? opts.outputTokens
      : 0;
    const reasoningTokens = typeof opts.reasoningTokens === 'number' && Number.isFinite(opts.reasoningTokens)
      ? opts.reasoningTokens
      : undefined;
    const reasoningPart = reasoningTokens !== undefined ? `, reasoning_tokens=${reasoningTokens}` : '';
    super(
      `judge output parse failed: unparseable judge response (${opts.responseChars} chars, stop_reason=${stopReason}, output_tokens=${outputTokens}${reasoningPart})`,
    );
    this.name = 'JudgeParseError';
    this.stopReason = stopReason;
    this.outputTokens = outputTokens;
    this.reasoningTokens = reasoningTokens;
    this.responseChars = opts.responseChars;
  }
}

export function isJudgeParseError(err: unknown): err is Error {
  return err instanceof JudgeParseError || (err instanceof Error && err.message.includes('judge output parse failed'));
}

function matchesTuple(entry: GradeBackoffEntry, key: GradeBackoffKey): boolean {
  return (
    entry.evidence_sig === key.evidenceSig &&
    entry.judge_model_id === key.judgeModelId &&
    entry.prompt_version === key.promptVersion
  );
}

export class GradeParseBackoff {
  private dirty = false;

  private constructor(private readonly entries: Record<string, GradeBackoffEntry>) {}

  static async load(engine: Pick<BrainEngine, 'getConfig'>): Promise<GradeParseBackoff> {
    if (typeof engine.getConfig !== 'function') return new GradeParseBackoff({});
    let raw: string | null = null;
    try {
      raw = await engine.getConfig(GRADE_TAKES_PARSE_BACKOFF_KEY);
    } catch (err) {
      rethrowCapabilityRefusal(err);
      console.error(`[grade_takes] could not read parse backoff state: ${err instanceof Error ? err.message : String(err)}`);
      return new GradeParseBackoff({});
    }
    if (!raw) return new GradeParseBackoff({});
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return new GradeParseBackoff({});
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new GradeParseBackoff({});
    const entries: Record<string, GradeBackoffEntry> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, Partial<GradeBackoffEntry>>)) {
      if (
        v &&
        typeof v.evidence_sig === 'string' &&
        typeof v.judge_model_id === 'string' &&
        typeof v.prompt_version === 'string' &&
        typeof v.attempts === 'number' &&
        Number.isSafeInteger(v.attempts) &&
        v.attempts >= 1 &&
        typeof v.last_failed_at === 'string' &&
        typeof v.backoff_until === 'string'
      ) {
        entries[k] = {
          evidence_sig: v.evidence_sig,
          judge_model_id: v.judge_model_id,
          prompt_version: v.prompt_version,
          attempts: v.attempts,
          last_failed_at: v.last_failed_at,
          backoff_until: v.backoff_until,
          ...(typeof v.stop_reason === 'string' ? { stop_reason: v.stop_reason } : {}),
          ...(typeof v.output_tokens === 'number' && Number.isFinite(v.output_tokens) ? { output_tokens: v.output_tokens } : {}),
        };
      }
    }
    return new GradeParseBackoff(entries);
  }

  /** ISO instant when backoff expires for this exact tuple, or null when grading is allowed now. */
  backoffUntil(key: GradeBackoffKey, nowMs = Date.now()): string | null {
    const entry = this.entries[String(key.takeId)];
    if (!entry || !matchesTuple(entry, key)) return null;
    const untilMs = Date.parse(entry.backoff_until);
    return Number.isFinite(untilMs) && untilMs > nowMs ? entry.backoff_until : null;
  }

  /** Count of takes currently backed off for (promptVersion, judgeModelId) so the window does not starve fresh takes. */
  activeCount(promptVersion: string, judgeModelId: string, nowMs = Date.now()): number {
    let count = 0;
    for (const entry of Object.values(this.entries)) {
      if (entry.prompt_version !== promptVersion || entry.judge_model_id !== judgeModelId) continue;
      const untilMs = Date.parse(entry.backoff_until);
      if (Number.isFinite(untilMs) && untilMs > nowMs) count += 1;
    }
    return count;
  }

  recordFailure(
    key: GradeBackoffKey,
    err: unknown,
    nowMs = Date.now(),
  ): GradeBackoffEntry {
    const idKey = String(key.takeId);
    const prior = this.entries[idKey];
    const attempts = prior && matchesTuple(prior, key) ? prior.attempts + 1 : 1;
    const entry: GradeBackoffEntry = {
      evidence_sig: key.evidenceSig,
      judge_model_id: key.judgeModelId,
      prompt_version: key.promptVersion,
      attempts,
      last_failed_at: new Date(nowMs).toISOString(),
      backoff_until: new Date(nowMs + gradeBackoffMs(attempts)).toISOString(),
      ...(err instanceof JudgeParseError ? { stop_reason: err.stopReason, output_tokens: err.outputTokens } : {}),
    };
    this.entries[idKey] = entry;
    this.dirty = true;
    return entry;
  }

  clear(takeId: number): void {
    const idKey = String(takeId);
    if (!(idKey in this.entries)) return;
    delete this.entries[idKey];
    this.dirty = true;
  }

  async save(engine: Pick<BrainEngine, 'setConfig'>, nowMs = Date.now()): Promise<void> {
    if (!this.dirty || typeof engine.setConfig !== 'function') return;
    const cutoffMs = nowMs - RETENTION_AFTER_EXPIRY_MS;
    const kept = Object.entries(this.entries).filter(([, entry]) => {
      const untilMs = Date.parse(entry.backoff_until);
      return Number.isFinite(untilMs) && untilMs > cutoffMs;
    });
    if (kept.length > MAX_BACKOFF_ENTRIES) {
      kept.sort((a, b) => Date.parse(b[1].last_failed_at) - Date.parse(a[1].last_failed_at));
      kept.length = MAX_BACKOFF_ENTRIES;
    }
    const payload = Object.fromEntries(kept);
    try {
      await engine.setConfig(GRADE_TAKES_PARSE_BACKOFF_KEY, JSON.stringify(payload));
      for (const k of Object.keys(this.entries)) {
        if (!(k in payload)) delete this.entries[k];
      }
      this.dirty = false;
    } catch (err) {
      rethrowCapabilityRefusal(err);
      console.error(`[grade_takes] could not persist parse backoff state: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
