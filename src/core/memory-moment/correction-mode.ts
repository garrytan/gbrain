/**
 * Single runtime mode enum for scoped owner-correction behavior:
 *   memory_moment.correction_mode = 'off' | 'shadow' | 'draft_only'
 *
 * Precedence & safety invariants:
 *   - Default is strictly 'off' (zero behavior change on existing brains).
 *   - Env override GBRAIN_MEMORY_MOMENT_CORRECTION_MODE takes precedence over DB config.
 *   - Invalid or unreadable values fail closed to 'off'.
 *   - Hot-memory rule suppression fires ONLY in 'draft_only' (never in 'off' or 'shadow').
 *   - Legacy memory_moment.* booleans remain untouched when correction_mode === 'off'.
 */
import type { BrainEngine } from '../engine.ts';
import { readMemoryMomentEnvRaw } from './contract-envelope.ts';

export const CORRECTION_MODE_CONFIG_KEY = 'memory_moment.correction_mode';
export const CORRECTION_MODE_ENV = 'GBRAIN_MEMORY_MOMENT_CORRECTION_MODE';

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
  opts: { env?: Record<string, string | undefined>; modeOverride?: CorrectionMode } = {},
): Promise<CorrectionMode> {
  if (opts.modeOverride !== undefined) {
    return parseCorrectionMode(opts.modeOverride);
  }
  const envVal = readMemoryMomentEnvRaw(CORRECTION_MODE_ENV, opts.env);
  if (envVal !== undefined && envVal.trim() !== '') {
    return parseCorrectionMode(envVal);
  }
  if (!engine) return 'off';
  try {
    const stored = await engine.getConfig(CORRECTION_MODE_CONFIG_KEY);
    return parseCorrectionMode(stored);
  } catch {
    return 'off';
  }
}

export function isHotMemoryRuleSuppressionActive(mode: CorrectionMode): boolean {
  return mode === 'draft_only';
}
