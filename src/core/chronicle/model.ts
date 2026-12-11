/**
 * Life Chronicle event extraction model selection.
 *
 * Kept as a leaf module (like src/core/questions/model.ts and
 * src/core/fence-repair/model.ts) so `gbrain models` can report the exact
 * runtime route without pulling chronicle execution into its import graph.
 */
import type { ConfigReader } from '../config-snapshot.ts';
import { getChatModel } from '../ai/gateway.ts';
import { resolveAlias, resolveModelDetailed, TIER_DEFAULTS, type ResolveSource } from '../model-config.ts';

export const CHRONICLE_MODEL_KEY = 'models.chronicle';

export type ChronicleModelSource = ResolveSource | 'chat_config';

/**
 * Resolve the model used by Life Chronicle event extraction (cycle phase,
 * standalone job, backfill cost estimation, and upgrade notice).
 *
 * Precedence:
 *   1. `models.chronicle` (alias-resolved)
 *   2. configured chat model (`getChatModel()` — preserves exact existing
 *      behavior when `models.chronicle` is unset, including `models.chat`,
 *      `models.tier.reasoning`, `models.default`, `GBRAIN_MODEL`, and pins)
 */
export async function resolveChronicleModel(engine: ConfigReader | null): Promise<string> {
  if (engine) {
    const own = (await engine.getConfig(CHRONICLE_MODEL_KEY))?.trim();
    if (own) return await resolveAlias(engine, own);
  }
  return getChatModel();
}

/**
 * Config-plane resolution with source attribution for `gbrain models`.
 * Checks `models.chronicle`, then `models.chat`, then the standard reasoning
 * tier chain so the reported model and source match what chronicle uses.
 */
export async function resolveChronicleModelWithSource(
  engine: ConfigReader | null,
): Promise<{ model: string; source: ChronicleModelSource }> {
  if (engine) {
    const own = (await engine.getConfig(CHRONICLE_MODEL_KEY))?.trim();
    if (own) return { model: await resolveAlias(engine, own), source: 'config_key' };
    const chat = (await engine.getConfig('models.chat'))?.trim();
    if (chat) return { model: await resolveAlias(engine, chat), source: 'chat_config' };
  }
  const detail = await resolveModelDetailed(engine, { tier: 'reasoning', fallback: TIER_DEFAULTS.reasoning });
  return { model: detail.model, source: detail.source };
}
