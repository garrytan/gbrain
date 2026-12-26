/**
 * gbrain#13441: until now a spending limit that ended a page's fact extraction after the model had been called used up
 * one of the page's five attempts, so raising the limit later never brought the page back. The limit no longer counts;
 * this finds the pages it had already cost. A few go back into the queue on their own; for many, the owner sees the
 * number and the estimate first (`gbrain facts retry-dead --list`, `gbrain doctor`) and releases them.
 */
import type { BrainEngine } from '../engine.ts';
import { loadPricingOverrides } from '../budget/budget-tracker.ts';
import { isModelPriceable } from '../budget/reservation-cost.ts';
import { readLimitStoppedFactsPagesSql, releaseLimitStoppedFactsPagesSql } from '../engine-sql/derived-coverage-queries.ts';
import { estimateFactsExtractionUsd } from '../page-embedding-budget.ts';
import { getFactsExtractionMaxTokens, getFactsExtractionModel, MAX_TURN_TEXT_CHARS } from './extract.ts';

/** Up to this many are read again without asking. */
export const LIMIT_STOPPED_ASK_ABOVE = 25;
export const LIMIT_STOPPED_KEY = 'spending-limit';
export const LIMIT_STOPPED_COMMAND = `gbrain facts retry-dead --reset ${LIMIT_STOPPED_KEY}`;

export interface LimitStopped { pages: number; /** At most, at list prices; null for a model without a price. */ estimate_usd: number | null; model: string }

export async function readLimitStoppedFactsPages(engine: BrainEngine, sourceIds: readonly string[] | null = null): Promise<LimitStopped | null> {
  const sizes = await readLimitStoppedFactsPagesSql(engine, MAX_TURN_TEXT_CHARS, sourceIds);
  if (!sizes.length) return null;
  const [model, maxTokens, overrides] = await Promise.all([getFactsExtractionModel(engine), getFactsExtractionMaxTokens(engine), loadPricingOverrides(engine)]);
  const estimate = isModelPriceable(model, 'chat', overrides)
    ? sizes.reduce((sum, bytes) => {
      const calls = Math.max(1, Math.ceil(bytes / MAX_TURN_TEXT_CHARS));
      return sum + calls * estimateFactsExtractionUsd(model, Math.min(bytes, MAX_TURN_TEXT_CHARS), maxTokens, overrides);
    }, 0) : null;
  return { pages: sizes.length, estimate_usd: estimate, model };
}

/** Puts a few such pages back into the queue; leaves more than that for the owner to decide. */
export async function releaseFewLimitStoppedFactsPages(engine: BrainEngine): Promise<number> {
  const sizes = await readLimitStoppedFactsPagesSql(engine, MAX_TURN_TEXT_CHARS, null);
  return sizes.length > 0 && sizes.length <= LIMIT_STOPPED_ASK_ABOVE ? releaseLimitStoppedFactsPagesSql(engine) : 0;
}

export { releaseLimitStoppedFactsPagesSql as releaseLimitStoppedFactsPages };

export function limitStoppedLine(found: LimitStopped): string {
  return `${found.pages} page(s) were given up because a spending limit ended their fact extraction five times. Reading them again costs ${
    found.estimate_usd === null ? `an unknown amount (${found.model} has no known price)` : `at most about $${found.estimate_usd.toFixed(2)} with ${found.model}`}. If the user agrees: ${LIMIT_STOPPED_COMMAND}`;
}
