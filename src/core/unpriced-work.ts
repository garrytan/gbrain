/**
 * What a paid command says before the user's yes when GBrain has no price for the model it will call: it can't
 * estimate the run, and nothing stops the run at an amount the user did not set. `null` when the price is known.
 */
import { configureGatewayIfUninitialized, getChatModel, getEmbeddingModel } from './ai/gateway.ts';
import { loadPricingOverrides } from './budget/budget-tracker.ts';
import { isModelPriceable, type BudgetKind } from './budget/reservation-cost.ts';
import { EMBED_BACKFILL_JOB_NAMES } from './embed-consent.ts';
import type { BrainEngine } from './engine.ts';
import type { RemediationPlan } from './remediation/types.ts';

async function unpriced(engine: BrainEngine, kind: BudgetKind, model: () => string): Promise<string | null> {
  configureGatewayIfUninitialized();
  let id: string;
  try { id = model(); } catch { return null; } // no gateway: the command stops before it spends
  if (isModelPriceable(id, kind) || isModelPriceable(id, kind, await loadPricingOverrides(engine))) return null;
  return `GBrain has no price for ${id}, so it can't say what this costs.`;
}

/** For work on `model`, or on the configured chat model. */
export const unpricedChat = (engine: BrainEngine, model?: string): Promise<string | null> => unpriced(engine, 'chat', () => model || getChatModel());

/** For a remediation plan, which counts embedding with an unpriced model as $0. */
export async function unpricedPlan(engine: BrainEngine, plan: Pick<RemediationPlan, 'plan'> | null): Promise<string | null> {
  return plan?.plan.some(step => EMBED_BACKFILL_JOB_NAMES.has(step.job)) ? unpriced(engine, 'embed', getEmbeddingModel) : null;
}
