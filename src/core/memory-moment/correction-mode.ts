/**
 * Single runtime mode enum for scoped owner-correction behavior:
 *   memory_moment.correction_mode = 'off' | 'shadow' | 'draft_only'
 *
 * Precedence & safety invariants:
 *   - Default is strictly 'off' (zero behavior change on existing brains).
 *   - Env override GBRAIN_MEMORY_MOMENT_CORRECTION_MODE takes precedence over DB config.
 *   - Invalid or unreadable values fail closed to 'off' (while rethrowing engine_capability_missing).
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

export const CORRECTION_MODES = ['off', 'shadow', 'draft_only'] as const;

export function parseCorrectionMode(raw: unknown): CorrectionMode {
  if (typeof raw !== 'string') return 'off';
  const normalized = raw.trim().toLowerCase();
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const readPromise = engine.getConfig(CORRECTION_MODE_CONFIG_KEY);
    readPromise.catch(() => {}); // silent-read-ok: error handled below if read settles before timeout
    const stored = await Promise.race([
      readPromise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return parseCorrectionMode(stored);
  } catch (err) { // silent-read-ok: fail closed to off on transient config read error while propagating capability refusals
    rethrowCapabilityRefusal(err);
    return 'off';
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
