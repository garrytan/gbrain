/**
 * Standing-question answer model selection (GST-5627).
 *
 * Kept as a leaf module (like src/core/fence-repair/model.ts) so `gbrain models`
 * can report the exact runtime route without pulling retrieval or refresh
 * dependencies into its import graph.
 */
import type { ConfigReader } from '../config-snapshot.ts';
import { embeddedSettingsRecord, isEmbeddedEngine } from '../embedded-engine.ts';
import { embeddedEngineInScope } from '../engine-scope.ts';
import { isChatProviderKeyReady, resolveModelDetailed, type ResolveSource } from '../model-config.ts';
import { normalizeModelId } from '../model-id.ts';
import type { PinRow } from './store.ts';

export type RefreshMode = 'full' | 'incremental';
export type QuestionModelSource = ResolveSource | 'measured_default';

/**
 * Measured default for `mode: 'full'` standing-question refreshes (GST-5627,
 * gbrain-evals#724): `particle:particle-1` matches Claude Opus 5.5 within noise
 * (-0.4 pp, 95% CI [-1.3, 0.0], 60/60 contradiction recall) at ~0.057x cost.
 * Applied only when unpinned and `PARTICLE_API_KEY` is configured; otherwise
 * falls back to the deep tier default. Non-full (`incremental`) refreshes stay
 * on the deep tier.
 */
export const STANDING_QUESTIONS_FULL_MEASURED_DEFAULT = 'particle:particle-1';

export interface ResolveQuestionModelOpts {
  mode?: RefreshMode;
  env?: Record<string, string | undefined>;
}

const NON_MONOTONIC = /\b(latest|current(ly)?|now|today|most recent|newest|recent(ly)?|cheapest|best|worst|top|highest|lowest|largest|smallest|only|still|last)\b/i;

/** True when a refresh of `pin` runs in `mode: 'full'` rather than editing the previous answer. */
export function isFullRefresh(
  pin: Pick<PinRow, 'question' | 'answer'>,
  needsFull: boolean,
  explicitFull = false,
): boolean {
  return explicitFull === true
    || !pin.answer.some(s => s.origin === 'model')
    || needsFull
    || NON_MONOTONIC.test(pin.question);
}

export async function resolveQuestionModelWithSource(
  engine: ConfigReader | null,
  pin: Pick<PinRow, 'model'> = { model: null },
  opts: ResolveQuestionModelOpts = {},
): Promise<{ model: string; source: QuestionModelSource }> {
  const resolved = await resolveModelDetailed(engine, {
    cliFlag: pin.model?.trim() || undefined,
    configKey: 'models.standing_questions',
    deprecatedConfigKey: 'models.auto_think',
    tier: 'deep',
    fallback: 'opus',
  });
  const model = normalizeModelId(resolved.model);
  const embedded = (engine && isEmbeddedEngine(engine) ? engine : undefined) ?? embeddedEngineInScope();
  if (!opts.env && embedded && (resolved.source === 'tier_default' || resolved.source === 'fallback')) {
    const embeddedChat = embeddedSettingsRecord(embedded)?.ai?.models?.chat?.trim();
    if (embeddedChat) {
      return { model: normalizeModelId(embeddedChat), source: resolved.source };
    }
  }
  const pinnedByFile = !opts.env && !embedded && Boolean(resolved.from_file_pin);
  if (
    opts.mode === 'full'
    && !pinnedByFile
    && (resolved.source === 'tier_default' || resolved.source === 'fallback')
  ) {
    if (isChatProviderKeyReady(STANDING_QUESTIONS_FULL_MEASURED_DEFAULT, opts.env, engine)) {
      return { model: STANDING_QUESTIONS_FULL_MEASURED_DEFAULT, source: 'measured_default' };
    }
  }
  return { model, source: resolved.source };
}

export async function resolveQuestionModel(
  engine: ConfigReader | null,
  pin: Pick<PinRow, 'model'>,
  opts: ResolveQuestionModelOpts = {},
): Promise<string> {
  return (await resolveQuestionModelWithSource(engine, pin, opts)).model;
}
