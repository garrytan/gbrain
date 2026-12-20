/**
 * Single runtime mode enum for scoped owner-correction behavior:
 *   memory_moment.correction_mode = 'off' | 'shadow' | 'draft_only'
 *
 * Precedence & safety invariants:
 *   - Default for unset config is 'draft_only' so eligible personal brains (fresh and upgraded)
 *     enforce owner-confirmed scoped corrections automatically (zero effect when no scoped rules
 *     exist; non-personal brains and shared/unverified rooms still fail closed silently).
 *   - Explicit opt-out ('off') or 'shadow' in DB config or GBRAIN_MEMORY_MOMENT_CORRECTION_MODE
 *     is strictly honored, with env taking precedence over DB config.
 *   - Unrecognized/malformed strings, missing engine, or unreadable/timed-out config reads fail
 *     closed to 'off' (or degraded fail-closed in getCorrectionModeStrict; always rethrowing
 *     engine_capability_missing).
 *   - Hot-memory rule suppression fires ONLY in 'draft_only' (never in 'off' or 'shadow').
 *   - Legacy memory_moment.* booleans remain untouched when correction_mode === 'off'.
 */
import type { BrainEngine } from '../engine.ts';
import { parseRuleContext } from '../facts/rule-resolution-pure.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { readMemoryMomentEnvRaw } from './contract-envelope.ts';

export const CORRECTION_MODE_CONFIG_KEY = 'memory_moment.correction_mode';
export const CORRECTION_MODE_ENV = 'GBRAIN_MEMORY_MOMENT_CORRECTION_MODE';
const DEFAULT_CONFIG_READ_TIMEOUT_MS = 500;

export type CorrectionMode = 'off' | 'shadow' | 'draft_only';

export const DEFAULT_CORRECTION_MODE: CorrectionMode = 'draft_only';
export const CORRECTION_MODES = ['off', 'shadow', 'draft_only'] as const;

export function parseCorrectionMode(raw: unknown): CorrectionMode {
  if (raw === undefined || raw === null) return DEFAULT_CORRECTION_MODE;
  if (typeof raw !== 'string') return 'off';
  const normalized = raw.trim().toLowerCase();
  if (normalized === '') return DEFAULT_CORRECTION_MODE;
  if (normalized === 'shadow' || normalized === 'draft_only' || normalized === 'off') {
    return normalized;
  }
  return 'off';
}

export async function getCorrectionMode(
  engine: BrainEngine | null | undefined,
  opts: { env?: Record<string, string | undefined>; modeOverride?: CorrectionMode; timeoutMs?: number } = {},
): Promise<CorrectionMode> {
  if (opts.modeOverride !== undefined) {
    return parseCorrectionMode(opts.modeOverride);
  }
  const envVal = readMemoryMomentEnvRaw(CORRECTION_MODE_ENV, opts.env);
  if (envVal !== undefined && envVal.trim() !== '') {
    return parseCorrectionMode(envVal);
  }
  if (!engine) return 'off';
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CONFIG_READ_TIMEOUT_MS;
  const TIMEOUT_SENTINEL = Symbol('correction_mode_read_timeout');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const readPromise = engine.getConfig(CORRECTION_MODE_CONFIG_KEY);
    readPromise.catch(() => {}); // silent-read-ok: error handled below if read settles before timeout
    const stored = await Promise.race([
      readPromise,
      new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
        timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (stored === TIMEOUT_SENTINEL) return 'off';
    return parseCorrectionMode(stored);
  } catch (err) { // silent-read-ok: fail closed to off on transient config read error while propagating capability refusals
    rethrowCapabilityRefusal(err);
    return 'off';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Strict correction-mode read for security-critical pre-tool hooks: distinguishes a genuine
 * 'off' setting from a DB read failure or timeout so callers can fail closed on outbound sends.
 */
export async function getCorrectionModeStrict(
  engine: BrainEngine | null | undefined,
  opts: { env?: Record<string, string | undefined>; timeoutMs?: number } = {},
): Promise<{ ok: true; mode: CorrectionMode } | { ok: false; reason: 'config_read_failed' | 'config_read_timeout' }> {
  const envVal = readMemoryMomentEnvRaw(CORRECTION_MODE_ENV, opts.env);
  if (envVal !== undefined && envVal.trim() !== '') {
    return { ok: true, mode: parseCorrectionMode(envVal) };
  }
  if (!engine) return { ok: true, mode: 'off' };
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CONFIG_READ_TIMEOUT_MS;
  const TIMEOUT_SENTINEL = Symbol('correction_mode_timeout');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const readPromise = engine.getConfig(CORRECTION_MODE_CONFIG_KEY);
    readPromise.catch(() => {}); // silent-read-ok: error handled below if read settles before timeout
    const stored = await Promise.race([
      readPromise,
      new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
        timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (stored === TIMEOUT_SENTINEL) return { ok: false, reason: 'config_read_timeout' };
    return { ok: true, mode: parseCorrectionMode(stored) };
  } catch (err) {
    rethrowCapabilityRefusal(err);
    return { ok: false, reason: 'config_read_failed' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function isHotMemoryRuleSuppressionActive(mode: CorrectionMode): boolean {
  return mode === 'draft_only';
}

export function isRuleMetaFact(fact: { context?: string | null }): boolean {
  return parseRuleContext(fact.context) !== null;
}

export function filterRuleMetaCardFacts<
  TCard extends { recent_facts?: ReadonlyArray<{ id: string }> },
  TRow extends { id: number | string; context?: string | null },
>(
  card: TCard,
  factRows: readonly TRow[] | undefined,
  suppressRuleMeta: boolean,
  copyVis: (src: TCard, next: TCard) => TCard,
): { card: TCard; factRows: TRow[] } {
  const rows = [...(factRows ?? [])];
  if (!suppressRuleMeta) return { card, factRows: rows };
  const ruleFactIds = new Set(rows.filter(isRuleMetaFact).map((r) => String(r.id)));
  const cleanedCard =
    ruleFactIds.size > 0 && Array.isArray(card.recent_facts)
      ? copyVis(card, { ...card, recent_facts: card.recent_facts.filter((rf) => !ruleFactIds.has(rf.id)) })
      : card;
  return { card: cleanedCard, factRows: rows.filter((r) => !isRuleMetaFact(r)) };
}
