/**
 * C1 A1: the capability refusal that ended a write, kept in this process so the write's caller gets it back labelled.
 *
 * A write whose preparation an engine refuses (`engine_capability_missing`, rust-engine/errors.ts `capabilityMissing`)
 * ends `failed` with only the code and message stored (journal.ts completeWrite); the refusal's reason and detail (which
 * member, which capability) are not persisted. When this process recorded the failure it still holds the original
 * refusal, and writeResponse rethrows it instead of the error rebuilt from the row. Nothing stored changes: no column,
 * no error_detail, no receipt field. A write another process failed is not here and still answers unlabelled.
 *
 * Bounded: the newest MAX_KEPT refusals by write id; an older one falls back to the rebuilt error.
 */
import { isEngineCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { WriteRequest } from './model.ts';

const CODE = 'engine_capability_missing';
const MAX_KEPT = 256;
const kept = new Map<string, Error>();

/** Keeps `error` for `terminal` when this process just recorded it as that write's failure (same code and message). */
export function keepCapabilityRefusal(terminal: WriteRequest, error: unknown): void {
  if (!(error instanceof Error) || !isEngineCapabilityRefusal(error)) return;
  if (terminal.state !== 'failed' || terminal.error_code !== CODE || terminal.error_message !== error.message) return;
  kept.delete(terminal.id);
  kept.set(terminal.id, error);
  if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
}

/** The original refusal of a write this process failed with `engine_capability_missing`, if it still holds it. */
export function keptCapabilityRefusal(row: WriteRequest): Error | undefined {
  if (row.state !== 'failed' || row.error_code !== CODE) return undefined;
  const error = kept.get(row.id);
  return error && error.message === row.error_message ? error : undefined;
}
