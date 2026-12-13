/**
 * Model routes of the nightly quality probe (#5872), resolved against the
 * live brain by the caller that holds the engine — the same shape as the
 * #3676 search-config snapshot. `gbrain eval longmemeval` and
 * `gbrain eval cross-modal` run without a brain by design, so the autopilot
 * step resolves here and passes the result through their existing flags and
 * `RunOpts`:
 *
 *   reader     models.eval.longmemeval → models.tier.reasoning → models.default
 *              → GBRAIN_MODEL → key-aware reasoning default
 *              → `gbrain eval longmemeval --model <reader>`
 *   extractor  models.tier.utility → models.default → GBRAIN_MODEL
 *              → key-aware utility default
 *              → LongMemEval `RunOpts.extractorModel`
 *   slots      models.eval.cross_modal.slot_{a,b,c}; unset or blank leaves the
 *              panel default (DEFAULT_SLOTS) under the #4636 substitution
 *              → `gbrain eval cross-modal --slot-<x>-model <m>`
 *
 * The reader chain is the one `gbrain models` reports for
 * `models.eval.longmemeval`; `gbrain models` reads these routes too, so the
 * report shows what the probe takes.
 */

import { existsSync, readFileSync } from 'node:fs';
import type { ConfigReader } from '../config-snapshot.ts';
import { configPath } from '../config.ts';
import { parsePricingOverrides } from '../budget/budget-tracker.ts';
import { isAllowedPricingOverrideKey, type PricingOverrides } from '../budget/reservation-cost.ts';
import {
  TIER_DEFAULTS,
  resolveAlias,
  resolveModelDetailed,
  type ResolveModelOpts,
  type ResolvedModel,
} from '../model-config.ts';

export type NightlyProbeSlotId = 'A' | 'B' | 'C';

export const NIGHTLY_PROBE_READER_ROUTE = {
  configKey: 'models.eval.longmemeval',
  tier: 'reasoning',
  envVar: 'GBRAIN_MODEL',
  fallback: TIER_DEFAULTS.reasoning,
} as const satisfies ResolveModelOpts;

export const NIGHTLY_PROBE_EXTRACTOR_ROUTE = {
  tier: 'utility',
  fallback: TIER_DEFAULTS.utility,
} as const satisfies ResolveModelOpts;

export const NIGHTLY_PROBE_SLOT_KEYS: Readonly<Record<NightlyProbeSlotId, string>> = Object.freeze({
  A: 'models.eval.cross_modal.slot_a',
  B: 'models.eval.cross_modal.slot_b',
  C: 'models.eval.cross_modal.slot_c',
});

export interface NightlyProbeModelRoutes {
  reader: ResolvedModel;
  extractor: ResolvedModel;
  /** Alias-expanded model per slot whose config key is set; unset and blank keys are absent. */
  slots: Partial<Record<NightlyProbeSlotId, string>>;
}

/**
 * The probe could not refresh its gateway or read its model routes. The
 * message names the routes so the `error` audit row says what failed.
 */
export class NightlyProbeModelRoutesError extends Error {
  constructor(cause: unknown) {
    super(
      `nightly-quality-probe: could not resolve the model routes ` +
      `(reader, extractor, judge slots) from the brain: ` +
      `${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = 'NightlyProbeModelRoutesError';
  }
}

/**
 * The judge-slot pins `models.eval.cross_modal.slot_{a,b,c}`, alias-expanded;
 * unset and blank keys are absent. The one reader for the nightly probe and
 * `gbrain eval cross-modal` (#6486), so the two cannot resolve a pin
 * differently.
 */
export async function readCrossModalSlotConfig(engine: ConfigReader): Promise<Partial<Record<NightlyProbeSlotId, string>>> {
  const slots: Partial<Record<NightlyProbeSlotId, string>> = {};
  for (const [id, key] of Object.entries(NIGHTLY_PROBE_SLOT_KEYS) as Array<[NightlyProbeSlotId, string]>) {
    const value = (await engine.getConfig(key))?.trim();
    if (value) slots[id] = await resolveAlias(engine, value);
  }
  return slots;
}

/**
 * `gbrain eval cross-modal`'s slot reader (#6486): opens the brain through
 * `connect` (the CLI passes a probe-only connect, which starts no migration),
 * reads the pins and closes it. Called only when a slot has no flag; the
 * caller treats a throw (no brain, brain busy) as "no pins", so the command
 * stays usable before `gbrain init`.
 */
export async function readCrossModalSlotConfigFrom(
  connect: () => Promise<ConfigReader & { disconnect(): Promise<void> }>,
): Promise<Partial<Record<NightlyProbeSlotId, string>>> {
  const engine = await connect();
  try {
    return await readCrossModalSlotConfig(engine);
  } finally {
    await engine.disconnect().catch(() => {});
  }
}

export type CrossModalPricingOverridesResult =
  | { status: 'loaded'; overrides: PricingOverrides }
  | { status: 'absent' }
  | { status: 'unreadable'; reason: string };

function isFiniteNonNegRate(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0;
}

function summarizePricingReadError(err: unknown): string {
  const msg = (err instanceof Error ? err.message : String(err)).replace(/:\/\/[^/\s@]+@/g, '://***@');
  return msg.replace(/\s+/g, ' ').trim().slice(0, 180) || 'unknown read error';
}

function isConfigFileUnreadable(cfgPath: string): boolean {
  if (!existsSync(cfgPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf-8'));
    return typeof parsed !== 'object' || parsed === null || Array.isArray(parsed);
  } catch {
    return true;
  }
}

export function parseCrossModalPricingOverridesStrict(raw: string | null | undefined): CrossModalPricingOverridesResult {
  if (raw == null || raw.trim() === '') return { status: 'absent' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'unreadable', reason: 'pricing.overrides is not valid JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { status: 'unreadable', reason: 'pricing.overrides is not a JSON object' };
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0) return { status: 'absent' };
  for (const [k, v] of entries) {
    const key = k.trim().toLowerCase();
    if (!isAllowedPricingOverrideKey(key)) {
      return { status: 'unreadable', reason: 'pricing.overrides contains a disallowed or invalid model key' };
    }
    if (isFiniteNonNegRate(v)) continue;
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      return { status: 'unreadable', reason: 'pricing.overrides contains a malformed rate entry' };
    }
    const obj = v as { input?: unknown; output?: unknown; pricePerMTok?: unknown; cache_read?: unknown; cache_write?: unknown };
    const input = obj.input ?? obj.pricePerMTok;
    const valid = isFiniteNonNegRate(input)
      && (obj.output === undefined || isFiniteNonNegRate(obj.output))
      && (obj.cache_read === undefined || isFiniteNonNegRate(obj.cache_read))
      && (obj.cache_write === undefined || isFiniteNonNegRate(obj.cache_write));
    if (!valid) {
      return { status: 'unreadable', reason: 'pricing.overrides contains a non-numeric or negative rate entry' };
    }
  }
  const overrides = parsePricingOverrides(parsed);
  return overrides ? { status: 'loaded', overrides } : { status: 'unreadable', reason: 'pricing.overrides could not be parsed' };
}

export async function readCrossModalPricingOverrides(engine: ConfigReader): Promise<CrossModalPricingOverridesResult> {
  try {
    return parseCrossModalPricingOverridesStrict(await engine.getConfig('pricing.overrides'));
  } catch (err) {
    return { status: 'unreadable', reason: summarizePricingReadError(err) };
  }
}

export async function readCrossModalPricingOverridesFrom(
  connect: () => Promise<ConfigReader & { disconnect(): Promise<void> }>,
  cfgPath: string = configPath(),
): Promise<CrossModalPricingOverridesResult> {
  let engine: ConfigReader & { disconnect(): Promise<void> };
  try {
    engine = await connect();
  } catch (err) {
    const code = err && typeof err === 'object'
      ? ((err as { canonicalCode?: unknown; code?: unknown }).canonicalCode ?? (err as { code?: unknown }).code)
      : undefined;
    if (code === 'requires_local_engine') return { status: 'absent' };
    if (code === 'no_brain') {
      return isConfigFileUnreadable(cfgPath)
        ? { status: 'unreadable', reason: 'brain config file could not be read or parsed' }
        : { status: 'absent' };
    }
    return { status: 'unreadable', reason: summarizePricingReadError(err) };
  }
  try {
    return await readCrossModalPricingOverrides(engine);
  } finally {
    await engine.disconnect().catch(() => {});
  }
}

export async function resolveNightlyProbeModelRoutes(
  engine: ConfigReader,
): Promise<NightlyProbeModelRoutes> {
  try {
    const reader = await resolveModelDetailed(engine, NIGHTLY_PROBE_READER_ROUTE);
    const extractor = await resolveModelDetailed(engine, NIGHTLY_PROBE_EXTRACTOR_ROUTE);
    return { reader, extractor, slots: await readCrossModalSlotConfig(engine) };
  } catch (err) {
    throw new NightlyProbeModelRoutesError(err);
  }
}
