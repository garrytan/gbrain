/**
 * The capability refusal of the optional Rust engine (docs/designs/RUST_ENGINE.md, "Error contract for the Rust
 * engine", decision D2): `engine_capability_missing` means the engine opened but does not implement what the caller
 * asked for. The check runs before any work, so nothing was written. Addon states (missing, mismatched) are not
 * refused here: the addon loader owns them and refuses before an engine exists.
 *
 * `detail` is caller-safe key=value text: the member, the capability, the outcome and what was written.
 */
import { opError, type OperationError } from '../ops/contract.ts';
import type { Capability } from '../engine-capabilities.ts';

/** What a refusal left behind: `none` when the check ran before any work. */
export type CapabilityOutcome = 'none' | 'partial' | 'unknown';



/** A stop a lane owes: who lifts it and when (rust-engine/receipt-stops.ts), so the refusal says both. */
export interface KnownStop { owner: string; due: string }


/**
 * The engine does not implement `capability`, which `member` (a BrainEngine member, operation or command name) needs.
 * With the default `outcome: 'none'` nothing ran; the raw-SQL backstop passes `partial` or `unknown` when it is reached
 * after earlier steps of a caller already ran.
 */
export function capabilityMissing(capability: Capability, member: string, outcome: CapabilityOutcome = 'none', stop?: KnownStop): OperationError {
  const nothingRan = outcome === 'none';
  return opError('engine_capability_missing',
    `This brain's engine does not support ${member}${stop ? ` (owner ${stop.owner}, due ${stop.due})` : ''} yet (it needs the ${capability} capability)${nothingRan ? ', so nothing ran.' : '.'}`,
    'Run it on a pglite or postgres brain, or wait for a gbrain release whose Rust engine supports it.',
    { reason: capability, detail: `member=${member} capability=${capability} outcome=${outcome} written=${nothingRan ? 'nothing' : outcome}${stop ? ` owner="${stop.owner}" due="${stop.due}"` : ''}` });
}

/**
 * The named refusals: why a served member refused this one call, as a bounded code. The shadow child records it beside
 * the capability (shadow/classify.ts), so the swap report counts each by name (evidence.ts `uncomparable_by_reason`).
 */
export type NamedRefusal = 'suppress_flagged_unseeded' | 'owner_only_lineage' | 'owner_only_closed' | 'withdrawal_overlay'
  | 'private_grant' | 'folder_rules_unseeded' | 'empty_source_scope';
const NAMED_REFUSAL = Symbol('gbrain.namedRefusal');

/** Marks `error` with its named refusal, as a hidden symbol key: the error's text, envelope and JSON stay as they are. */
export function nameRefusal<E extends object>(error: E, refusal: NamedRefusal): E {
  Object.defineProperty(error, NAMED_REFUSAL, { value: refusal, enumerable: false });
  return error;
}

/** The named refusal of `error`, if a member named one. */
export function namedRefusalOf(error: unknown): NamedRefusal | undefined {
  return error !== null && typeof error === 'object' ? (error as { [NAMED_REFUSAL]?: NamedRefusal })[NAMED_REFUSAL] : undefined;
}

/**
 * True when `e` is a capability refusal (`engine_capability_missing`). Fail-soft reads that turn other errors into an
 * empty answer rethrow this one, so a brain whose engine cannot serve the read refuses instead of answering. PGLite and
 * Postgres never raise it.
 */
export function isCapabilityMissing(e: unknown): e is OperationError {
  return e instanceof Error && (e as { code?: unknown }).code === 'engine_capability_missing';
}

/** Rethrow a capability refusal; any other error returns so the caller's fail-soft path runs. */
export function rethrowCapabilityMissing(e: unknown): void {
  if (isCapabilityMissing(e)) throw e;
}
