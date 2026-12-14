/**
 * Which engine capabilities each parity arm has, and what a parity case that
 * needs a missing capability expects on that arm.
 *
 * Pure data: no engine and no `bun:test` import, so `coverage.ts` (a plain
 * script) and `harness.ts` share one table. The arm list includes `rust`
 * before the Rust arm exists, so the coverage list can already say what the
 * Rust arm must do for every method.
 *
 * Two kinds of missing capability (RUST_ENGINE.md, D18):
 *  - `refuses`: the arm must throw `engine_capability_missing` naming the
 *    capability. The Rust engine has no SQL dialect, so every raw-SQL entry
 *    point refuses with reason `raw_sql`.
 *  - `n/a`: the arm has no such member at all and the case does not run there.
 *    `holdSchemaMigrationLock` is an optional member only Postgres implements;
 *    PGLite (and Rust) serialize schema migrations in-process instead
 *    (src/core/schema-migration-lock.ts).
 *
 * When `BrainEngine.capabilities` and `src/core/engine-capabilities.ts` land
 * (plan PR 5), `armCapabilities` reads the engine's own set instead of this
 * table, and the parity cases keep their `requires` declarations.
 */

/** Every engine arm a parity case can run on, present or planned. */
export const PARITY_ARMS = ['pglite', 'postgres', 'rust'] as const;
export type ParityArmName = typeof PARITY_ARMS[number];

/** Capabilities a parity case can require (a subset of the planned engine capability set). */
export type EngineCapability = 'raw_sql' | 'managed_persistence' | 'schema_migration_lock';

export interface MissingCapability {
  /** `refuses`: the arm throws `engine_capability_missing`; `n/a`: the case does not run on the arm. */
  kind: 'refuses' | 'n/a';
  /** The coverage-list cell for an arm without the capability. */
  label: string;
}

export function missingCapability(capability: EngineCapability): MissingCapability {
  switch (capability) {
    case 'raw_sql': return { kind: 'refuses', label: 'refuses:raw_sql' };
    case 'managed_persistence': return { kind: 'refuses', label: 'refuses:managed_persistence' };
    case 'schema_migration_lock': return { kind: 'n/a', label: 'n/a:postgres-only' };
    default: return assertNever(capability);
  }
}

export function armCapabilities(arm: ParityArmName): ReadonlySet<EngineCapability> {
  switch (arm) {
    case 'pglite': return new Set<EngineCapability>(['raw_sql', 'managed_persistence']);
    case 'postgres': return new Set<EngineCapability>(['raw_sql', 'managed_persistence', 'schema_migration_lock']);
    case 'rust': return new Set<EngineCapability>();
    default: return assertNever(arm);
  }
}

export function armHas(arm: ParityArmName, capability: EngineCapability | undefined): boolean {
  return capability === undefined || armCapabilities(arm).has(capability);
}

/**
 * True when `error` is the typed refusal for `capability`: code
 * `engine_capability_missing` and that capability as its reason. The code and
 * reason may sit on the error, its `detail`, or a structured `envelope`
 * (src/core/errors.ts), because the Rust error class is not written yet.
 */
export function isCapabilityRefusal(error: unknown, capability: EngineCapability): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const holders = [error, (error as { detail?: unknown }).detail, (error as { envelope?: unknown }).envelope,
    ((error as { envelope?: { detail?: unknown } }).envelope)?.detail]
    .filter((h): h is Record<string, unknown> => typeof h === 'object' && h !== null);
  const code = holders.some((h) => h.code === 'engine_capability_missing');
  const reason = holders.some((h) => h.reason === capability || h.capability === capability);
  return code && reason;
}

/**
 * True when `error` is a typed capability refusal of any capability: code `engine_capability_missing` on the error, its
 * `detail`, or a structured `envelope` (an envelope-only error counts too).
 */
export function isAnyCapabilityRefusal(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const holders = [error, (error as { detail?: unknown }).detail, (error as { envelope?: unknown }).envelope,
    ((error as { envelope?: { detail?: unknown } }).envelope)?.detail];
  return holders.some((h) => typeof h === 'object' && h !== null && (h as { code?: unknown }).code === 'engine_capability_missing');
}

/**
 * Which member refused, and which option or input of it (`(option listColumnsOnly)` gives `listColumnsOnly`; no text gives
 * `(none)`). A refusal whose `member=` text is a description, not a member name, has an empty `member` and the whole
 * description as its `option`: the harness fills `member` in with the call that raised it.
 */
export interface RefusalSource { member: string; option: string }

/**
 * The member and option a typed refusal names, read from its `detail` (`member=listPages (option listColumnsOnly)
 * capability=pages outcome=none written=nothing`, src/core/rust-engine/errors.ts), or null when it names no member.
 */
export function refusalSource(error: unknown): RefusalSource | null {
  if (typeof error !== 'object' || error === null) return null;
  const envelope = (error as { envelope?: { detail?: unknown } }).envelope;
  const detail = [(error as { detail?: unknown }).detail, envelope?.detail].find((d): d is string => typeof d === 'string');
  if (detail === undefined) return null;
  const named = /^member=([A-Za-z_]\w*)(?: \((.*)\))? capability=\S+/.exec(detail);
  if (named) return { member: named[1]!, option: named[2] === undefined ? '(none)' : named[2].replace(/^option /, '') };
  const described = /^member=(.*) capability=\S+/.exec(detail);
  return described ? { member: '', option: described[1]! } : null;
}

function assertNever(value: never): never {
  throw new Error(`engine-parity: unhandled value ${String(value)}`);
}
