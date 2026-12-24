/**
 * Changing facts.extraction_model never makes text that was already read due again: the new model reads new and changed
 * text only.
 *
 * The context hash of a facts row (page_segment_derivations) covers the model that read it, and the row stores only the
 * hash. So a row another model wrote is recognised by hashing its context under each model that may have written it: the
 * ones gbrain ships a price for, the ones the operator priced, and the ones the page's rows name (`output.model`). A row
 * written by any other model before rows named theirs isn't recognised, and is read again once.
 */
import type { PricingOverrides } from '../budget/budget-tracker.ts';
import { CANONICAL_PRICING } from '../model-pricing.ts';
import type { SegmentDerivationRow } from '../page-body/derivations.ts';

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/** The models that may have written a page's facts rows, the current one left out. */
function earlierModels(current: string, rows: readonly SegmentDerivationRow[], overrides: PricingOverrides | undefined): string[] {
  const named = rows.flatMap(row => { const model = (row.output as { model?: unknown } | null)?.model; return typeof model === 'string' ? [model] : []; });
  return [...new Set([...Object.keys(CANONICAL_PRICING), ...Object.keys(overrides ?? {}), ...named])].filter(model => model !== current);
}

/**
 * Finds the rows another model wrote under the same context. `contexts(model)` is every context hash the page's rows can
 * have under that model, in a fixed order; the result maps such a hash (hex) to the current model's hash of the same context.
 */
export function contextsOfEarlierModels(current: string, rows: readonly SegmentDerivationRow[], overrides: PricingOverrides | undefined,
  contexts: (model: string) => readonly Uint8Array[]): Map<string, Uint8Array> {
  const now = contexts(current);
  const known = new Set(now.map(hex));
  if (rows.every(row => known.has(hex(row.contextHash)))) return new Map();
  return new Map(earlierModels(current, rows, overrides).flatMap(model => contexts(model).map((hash, i) => [hex(hash), now[i]!] as const)));
}
