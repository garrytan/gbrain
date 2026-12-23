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
 * take_id and bound to (evidence_sig, judge_model_id, prompt_version,
 * claim_sig, call_opts_sig). Backoff progresses 24h -> 48h -> 96h, and after
 * GRADE_TAKES_MAX_PARSE_ATTEMPTS (4) consecutive parse failures on the same
 * tuple the take is parked (no more paid evidence searches or judge calls)
 * until the model, prompt, judge call options (output cap, thinking, effort),
 * or take changes, or an operator clears the config key. Parked entries are
 * never evicted by the retention cap, and a storage error reading the key
 * marks the ledger `loadFailed` so the phase stops before any paid call.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine, Take } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';

export const GRADE_TAKES_PARSE_BACKOFF_KEY = 'grade_takes.parse_backoff';

const HOUR_MS = 3_600_000;
export const GRADE_TAKES_BACKOFF_BASE_MS = 24 * HOUR_MS;
export const GRADE_TAKES_BACKOFF_MAX_MS = 7 * 24 * HOUR_MS;
export const GRADE_TAKES_MAX_PARSE_ATTEMPTS = 4;
const RETENTION_AFTER_EXPIRY_MS = 30 * 24 * HOUR_MS;
/** Cap on cooldown (not parked) entries kept per save; parked entries are kept on top of it. */
const MAX_COOLDOWN_ENTRIES = 2000;

export interface GradeBackoffKey {
  takeId: number;
  evidenceSig: string;
  judgeModelId: string;
  promptVersion: string;
  claimSig?: string;
  /** Fingerprint of the judge call options (output cap, thinking, effort); a change retries a parked take. */
  callOptsSig?: string;
}

export interface GradeBackoffEntry {
  evidence_sig: string;
  judge_model_id: string;
  prompt_version: string;
  claim_sig?: string;
  call_opts_sig?: string;
  attempts: number;
  last_failed_at: string;
  backoff_until: string | null;
  parked?: boolean;
  stop_reason?: string;
  output_tokens?: number;
}

export function takeClaimSig(take: Pick<Take, 'claim' | 'holder' | 'since_date'>): string {
  return createHash('sha256')
    .update(take.claim + '\u0000' + take.holder + '\u0000' + (take.since_date ?? ''))
    .digest('hex')
    .slice(0, 16);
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
    entry.prompt_version === key.promptVersion &&
    (!entry.claim_sig || !key.claimSig || entry.claim_sig === key.claimSig) &&
    (!entry.call_opts_sig || !key.callOptsSig || entry.call_opts_sig === key.callOptsSig)
  );
}

function isParked(entry: GradeBackoffEntry): boolean {
  return entry.parked === true || entry.attempts >= GRADE_TAKES_MAX_PARSE_ATTEMPTS;
}

function parseStoredEntries(raw: string | null): Record<string, GradeBackoffEntry> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error('[grade_takes] stored parse backoff state is not valid JSON; starting from an empty ledger');
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const entries: Record<string, GradeBackoffEntry> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, Partial<GradeBackoffEntry>>)) {
    const validUntil = v?.backoff_until === null || typeof v?.backoff_until === 'string';
    if (
      v &&
      typeof v.evidence_sig === 'string' &&
      typeof v.judge_model_id === 'string' &&
      typeof v.prompt_version === 'string' &&
      typeof v.attempts === 'number' &&
      Number.isSafeInteger(v.attempts) &&
      v.attempts >= 1 &&
      typeof v.last_failed_at === 'string' &&
      validUntil
    ) {
      const parked = v.parked === true || v.attempts >= GRADE_TAKES_MAX_PARSE_ATTEMPTS;
      entries[k] = {
        evidence_sig: v.evidence_sig,
        judge_model_id: v.judge_model_id,
        prompt_version: v.prompt_version,
        ...(typeof v.claim_sig === 'string' ? { claim_sig: v.claim_sig } : {}),
        ...(typeof v.call_opts_sig === 'string' ? { call_opts_sig: v.call_opts_sig } : {}),
        attempts: v.attempts,
        last_failed_at: v.last_failed_at,
        backoff_until: parked ? null : v.backoff_until!,
        ...(parked ? { parked: true } : {}),
        ...(typeof v.stop_reason === 'string' ? { stop_reason: v.stop_reason } : {}),
        ...(typeof v.output_tokens === 'number' && Number.isFinite(v.output_tokens) ? { output_tokens: v.output_tokens } : {}),
      };
    }
  }
  return entries;
}

function mergeTwoEntries(existing: GradeBackoffEntry | undefined, incoming: GradeBackoffEntry): GradeBackoffEntry {
  if (!existing) return incoming;
  const sameTuple = matchesTuple(existing, {
    takeId: 0,
    evidenceSig: incoming.evidence_sig,
    judgeModelId: incoming.judge_model_id,
    promptVersion: incoming.prompt_version,
    claimSig: incoming.claim_sig,
    callOptsSig: incoming.call_opts_sig,
  });
  if (!sameTuple) {
    return Date.parse(incoming.last_failed_at) >= Date.parse(existing.last_failed_at) ? incoming : existing;
  }
  const attempts = Math.max(existing.attempts, incoming.attempts);
  const parked = existing.parked === true || incoming.parked === true || attempts >= GRADE_TAKES_MAX_PARSE_ATTEMPTS;
  const newer = Date.parse(incoming.last_failed_at) >= Date.parse(existing.last_failed_at) ? incoming : existing;
  let backoffUntil: string | null = null;
  if (!parked) {
    const aMs = existing.backoff_until ? Date.parse(existing.backoff_until) : 0;
    const bMs = incoming.backoff_until ? Date.parse(incoming.backoff_until) : 0;
    backoffUntil = bMs >= aMs ? incoming.backoff_until : existing.backoff_until;
  }
  return { ...newer, attempts, ...(parked ? { parked: true } : {}), backoff_until: backoffUntil };
}

export class GradeParseBackoff {
  private readonly upserts = new Map<string, GradeBackoffEntry>();
  private readonly clears = new Set<string>();

  /**
   * `loadError` is set when the stored ledger could not be read (a thrown
   * storage error, not an absent key or corrupt JSON): the parked set is
   * unknown, so the phase must not retrieve evidence or call a judge.
   */
  private constructor(
    private readonly entries: Record<string, GradeBackoffEntry>,
    readonly loadError?: string,
  ) {}

  get loadFailed(): boolean {
    return this.loadError !== undefined;
  }

  static async load(engine: Pick<BrainEngine, 'getConfig'>): Promise<GradeParseBackoff> {
    if (typeof engine.getConfig !== 'function') return new GradeParseBackoff({});
    try {
      const raw = await engine.getConfig(GRADE_TAKES_PARSE_BACKOFF_KEY);
      return new GradeParseBackoff(parseStoredEntries(raw));
    } catch (err) {
      rethrowCapabilityRefusal(err);
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[grade_takes] could not read parse backoff state: ${message}`);
      return new GradeParseBackoff({}, message || 'unknown storage error');
    }
  }

  /**
   * Pre-retrieval gate: why this take is skipped BEFORE paid evidence search
   * (embeddings/rerank), or null when it may run. 'parked' after
   * GRADE_TAKES_MAX_PARSE_ATTEMPTS failures, 'cooldown' inside a backoff window,
   * both only for the same model, prompt, claim and judge call options.
   * Changing any of them bypasses it; an entry stored without a call-options
   * fingerprint matches every fingerprint.
   */
  skipReason(
    take: Pick<Take, 'id' | 'claim' | 'holder' | 'since_date'>,
    judgeModelId: string,
    promptVersion: string,
    nowMs = Date.now(),
    callOptsSig?: string,
  ): 'parked' | 'cooldown' | null {
    const entry = this.entries[String(take.id)];
    if (!entry) return null;
    if (entry.judge_model_id !== judgeModelId || entry.prompt_version !== promptVersion) return null;
    if (entry.claim_sig && entry.claim_sig !== takeClaimSig(take)) return null;
    if (entry.call_opts_sig && callOptsSig && entry.call_opts_sig !== callOptsSig) return null;
    if (isParked(entry)) return 'parked';
    if (!entry.backoff_until) return null;
    const untilMs = Date.parse(entry.backoff_until);
    return Number.isFinite(untilMs) && untilMs > nowMs ? 'cooldown' : null;
  }

  shouldSkipBeforeRetrieval(
    take: Pick<Take, 'id' | 'claim' | 'holder' | 'since_date'>,
    judgeModelId: string,
    promptVersion: string,
    nowMs = Date.now(),
    callOptsSig?: string,
  ): boolean {
    return this.skipReason(take, judgeModelId, promptVersion, nowMs, callOptsSig) !== null;
  }

  /** ISO instant when backoff expires for this exact tuple, 'parked' when capped, or null when allowed now. */
  backoffUntil(key: GradeBackoffKey, nowMs = Date.now()): string | null {
    const entry = this.entries[String(key.takeId)];
    if (!entry || !matchesTuple(entry, key)) return null;
    if (entry.parked === true || entry.attempts >= GRADE_TAKES_MAX_PARSE_ATTEMPTS) return 'parked';
    if (!entry.backoff_until) return null;
    const untilMs = Date.parse(entry.backoff_until);
    return Number.isFinite(untilMs) && untilMs > nowMs ? entry.backoff_until : null;
  }

  /** Count of takes currently backed off or parked for (promptVersion, judgeModelId). */
  activeCount(promptVersion: string, judgeModelId: string, nowMs = Date.now()): number {
    let count = 0;
    for (const entry of Object.values(this.entries)) {
      if (entry.prompt_version !== promptVersion || entry.judge_model_id !== judgeModelId) continue;
      if (entry.parked === true || entry.attempts >= GRADE_TAKES_MAX_PARSE_ATTEMPTS) {
        count += 1;
        continue;
      }
      if (entry.backoff_until) {
        const untilMs = Date.parse(entry.backoff_until);
        if (Number.isFinite(untilMs) && untilMs > nowMs) count += 1;
      }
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
    const parked = attempts >= GRADE_TAKES_MAX_PARSE_ATTEMPTS;
    const entry: GradeBackoffEntry = {
      evidence_sig: key.evidenceSig,
      judge_model_id: key.judgeModelId,
      prompt_version: key.promptVersion,
      ...(key.claimSig ? { claim_sig: key.claimSig } : {}),
      ...(key.callOptsSig ? { call_opts_sig: key.callOptsSig } : {}),
      attempts,
      last_failed_at: new Date(nowMs).toISOString(),
      backoff_until: parked ? null : new Date(nowMs + gradeBackoffMs(attempts)).toISOString(),
      ...(parked ? { parked: true } : {}),
      ...(err instanceof JudgeParseError ? { stop_reason: err.stopReason, output_tokens: err.outputTokens } : {}),
    };
    this.entries[idKey] = entry;
    this.clears.delete(idKey);
    this.upserts.set(idKey, entry);
    return entry;
  }

  /** Records a failure and stores it, trying a refused save again. Returns why nothing was stored, or null (see `save`). */
  async saveFailure(engine: Pick<BrainEngine, 'getConfig' | 'setConfig'>, key: GradeBackoffKey, err: unknown, nowMs: number,
    retryDelaysMs: readonly number[] = [500, 2_000]): Promise<string | null> {
    this.recordFailure(key, err, nowMs);
    let unsaved = await this.save(engine, nowMs);
    for (const delayMs of retryDelaysMs) {
      if (unsaved === null) break;
      await new Promise(resolve => setTimeout(resolve, delayMs));
      unsaved = await this.save(engine, nowMs);
    }
    return unsaved;
  }

  clear(takeId: number): void {
    const idKey = String(takeId);
    if (!(idKey in this.entries) && !this.upserts.has(idKey)) return;
    delete this.entries[idKey];
    this.upserts.delete(idKey);
    this.clears.add(idKey);
  }

  /**
   * Re-reads the latest stored blob before writing and merges only this run's
   * deltas so concurrent cycles do not clobber each other and a transient DB
   * read failure never overwrites existing backoffs with an empty map.
   * Returns the reason nothing was stored, or null: a caller that recorded a
   * failure must then stop paying, because the next run would not see it.
   */
  async save(engine: Pick<BrainEngine, 'getConfig' | 'setConfig'>, nowMs = Date.now()): Promise<string | null> {
    if (this.upserts.size === 0 && this.clears.size === 0) return null;
    if (typeof engine.setConfig !== 'function') return null;

    let merged: Record<string, GradeBackoffEntry> = {};
    if (typeof engine.getConfig === 'function') {
      try {
        const latestRaw = await engine.getConfig(GRADE_TAKES_PARSE_BACKOFF_KEY);
        merged = parseStoredEntries(latestRaw);
      } catch (err) {
        rethrowCapabilityRefusal(err);
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[grade_takes] skipping backoff save because latest state could not be read: ${message}`);
        return message || 'unknown storage error';
      }
    } else {
      merged = { ...this.entries };
    }

    for (const id of this.clears) delete merged[id];
    for (const [id, entry] of this.upserts) {
      merged[id] = mergeTwoEntries(merged[id], entry);
    }

    // Parked entries are never evicted: dropping one would re-enable paid
    // retries of a take that already failed four times. Cooldown entries are
    // pruned once expired past the retention window, then capped newest-first.
    const cutoffMs = nowMs - RETENTION_AFTER_EXPIRY_MS;
    const parked = Object.entries(merged).filter(([, entry]) => isParked(entry));
    const cooling = Object.entries(merged).filter(([, entry]) => {
      if (isParked(entry) || !entry.backoff_until) return false;
      const untilMs = Date.parse(entry.backoff_until);
      return Number.isFinite(untilMs) && untilMs > cutoffMs;
    });
    if (cooling.length > MAX_COOLDOWN_ENTRIES) {
      cooling.sort((a, b) => Date.parse(b[1].last_failed_at) - Date.parse(a[1].last_failed_at));
      cooling.length = MAX_COOLDOWN_ENTRIES;
    }
    const payload = Object.fromEntries([...parked, ...cooling]);
    try {
      await engine.setConfig(GRADE_TAKES_PARSE_BACKOFF_KEY, JSON.stringify(payload));
      for (const k of Object.keys(this.entries)) delete this.entries[k];
      Object.assign(this.entries, payload);
      this.upserts.clear();
      this.clears.clear();
      return null;
    } catch (err) {
      rethrowCapabilityRefusal(err);
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[grade_takes] could not persist parse backoff state: ${message}`);
      return message || 'unknown storage error';
    }
  }
}
