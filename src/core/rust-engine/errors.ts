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
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';

/** What a refusal left behind: `none` when the check ran before any work. */
export type CapabilityOutcome = 'none' | 'partial' | 'unknown';

/**
 * The engine does not implement `capability`, which `member` (a BrainEngine member, operation or command name) needs.
 * With the default `outcome: 'none'` nothing ran; the raw-SQL backstop passes `partial` or `unknown` when it is reached
 * after earlier steps of a caller already ran.
 */
export function capabilityMissing(capability: Capability, member: string, outcome: CapabilityOutcome = 'none'): OperationError {
  const nothingRan = outcome === 'none';
  return opError('engine_capability_missing',
    `This brain's engine does not support ${member} yet (it needs the ${capability} capability)${nothingRan ? ', so nothing ran.' : '.'}`,
    'Run it on a pglite or postgres brain, or wait for a gbrain release whose Rust engine supports it.',
    { reason: capability, detail: `member=${member} capability=${capability} outcome=${outcome} written=${nothingRan ? 'nothing' : outcome}` });
}

/**
 * The named refusals: why a served member refused this one call, as a bounded code. The shadow child records it beside
 * the capability (shadow/classify.ts), so the swap report counts each by name (evidence.ts `uncomparable_by_reason`).
 */
const NAMED_REFUSALS = ['suppress_flagged_unseeded', 'owner_only_lineage', 'owner_only_closed', 'withdrawal_overlay',
  'private_grant', 'folder_rules_unseeded', 'empty_source_scope', 'segmented_body_limit'] as const;
export type NamedRefusal = typeof NAMED_REFUSALS[number];

/**
 * The named refusals the owner socket carries (owner-ipc/codec.ts), sent as text: only `segmented_body_limit`, which a
 * client's import loop reads to fail one file, not the run. Every other name stays on the owner's side, so a client
 * refuses by the gate's message, as it did before the socket carried names (rust-engine-private-reads "stamped shadow
 * child").
 */
const SOCKET_NAMED_REFUSALS: readonly NamedRefusal[] = ['segmented_body_limit'];

/** `value` if it is a named refusal the owner socket carries, checked on both ends of the socket. */
export function asSocketNamedRefusal(value: unknown): NamedRefusal | undefined {
  return (SOCKET_NAMED_REFUSALS as readonly unknown[]).includes(value) ? value as NamedRefusal : undefined;
}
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
 * The Rust engine's named limit: it cannot store a page body over 1 MiB (a segmented body) yet. Every segmented write
 * opens its staging first (page-body/ingest.ts `openSegmentedStaging`), which raises this before it reads or writes.
 */
export function segmentedBodyRefusal(slug: string, bytes: number): OperationError {
  return nameRefusal(capabilityMissing('page_body', `openBodyStaging (a page body over 1 MiB: ${slug} is ${bytes} bytes, the limit is 1048576)`), 'segmented_body_limit');
}

/** True for `segmentedBodyRefusal` only: one page is too large; any other capability refusal is not this one. */
export function isSegmentedBodyRefusal(e: unknown): boolean {
  return isCapabilityMissing(e) && (e as { reason?: unknown }).reason === 'page_body' && namedRefusalOf(e) === 'segmented_body_limit';
}

/**
 * Import's per-file catch: rethrow any capability refusal (the engine refuses every file the same way, so the run stops
 * with the typed refusal) except `segmentedBodyRefusal`, which depends on one file's size and so fails only that file.
 */
export function rethrowUnlessPerFileRefusal(e: unknown): void {
  if (!isSegmentedBodyRefusal(e)) rethrowCapabilityRefusal(e);
}

/**
 * True when `e` is a capability refusal (`engine_capability_missing`). Fail-soft reads that turn other errors into an
 * empty answer rethrow this one, so a brain whose engine cannot serve the read refuses instead of answering. PGLite and
 * Postgres never raise it.
 */
export function isCapabilityMissing(e: unknown): e is OperationError {
  return e instanceof Error && (e as { code?: unknown }).code === 'engine_capability_missing';
}

/**
 * The named refusal of a step that works on SQL relations, called when `listCatalogRelations` answered
 * `store: 'keyspaces'` (the Rust engine). PGLite and Postgres answer `store: 'sql'` and never reach it.
 */
export function refuseKeyspaceStore(step: string, why: string): never {
  throw capabilityMissing('raw_sql', `${step} (${why})`);
}

/** Rethrow a capability refusal; any other error returns so the caller's fail-soft path runs. */
export function rethrowCapabilityMissing(e: unknown): void {
  if (isCapabilityMissing(e)) throw e;
}

/**
 * The named refusal of a step that still runs raw SQL (a repair's page or fact write, a privacy scan, a twin fold, the
 * refresh writer), on an engine without `raw_sql` (the Rust engine). The step calls it before it reads or writes, so
 * `step` names what did not run. PGLite, Postgres and transaction handles (no capability set) pass, so no SQL engine
 * path raises it. `capability` names a narrower missing family when there is one; `outcome` says what already ran.
 */
export function requireRawSql(engine: object, step: string, opts: { capability?: Capability; outcome?: CapabilityOutcome } = {}): void {
  if (!reports(engine, 'raw_sql')) throw capabilityMissing(opts.capability ?? 'raw_sql', step, opts.outcome);
}

/**
 * Whether `engine` can hold managed-checkout state at all. Without `managed_persistence` no worktree, refresh or
 * worktree-owned write can exist (their admission refuses above), so an owner scan over them has nothing to find and
 * returns empty instead of reading. PGLite, Postgres and transaction handles (no capability set) answer true.
 */
export function managesWorktrees(engine: object): boolean {
  return reports(engine, 'managed_persistence');
}

/**
 * Whether `engine` serves raw SQL. Callers with one raw statement ask it first, so an engine without `raw_sql` (the
 * Rust engine) answers from typed members or refuses plainly. PGLite, Postgres and transaction handles answer true.
 */
export function servesRawSql(engine: object): boolean {
  return reports(engine, 'raw_sql');
}

/** True unless `engine` carries a capability set without `capability`; an object with no set (a handle, a fake) passes. */
function reports(engine: object, capability: Capability): boolean {
  const caps = (engine as { capabilities?: ReadonlySet<Capability> }).capabilities;
  return typeof caps?.has !== 'function' || caps.has(capability);
}
