/**
 * The read-only swap plan (`gbrain engine swap --to rust --plan`, PR S5a; docs/designs/RUST_ENGINE.md "Swap and the way
 * back"). Nothing here writes: it reads the refresh journal, the storage mode and the shadow status; the caller passes the
 * environment and service definitions by name and the free disk space.
 *
 * Order: the managed-storage gate and then the refresh gate (row L7-1) run before any readiness criterion is read,
 * and refuse with `engine_swap_refused` / `managed_storage` or `refresh_unsettled`. Every other blocker is a NOT READY verdict in a plan that can be read
 * but not run.
 */
import { createHash } from 'node:crypto';
import { collationReport, type CollationReport } from './collation-report.ts';
import { FAILBACK_ACCEPTED_LOSSES, FAILBACK_KNOWN_LIMITS, FINGERPRINT_RULE_TEXT, RUST_REMOTE_LIMITS, WAY_BACK_TEXT } from './failback.ts';
import { failbackLosses, type FailbackLosses } from './failback-read.ts';
import type { BrainEngine } from '../engine.ts';
import type { EngineCapabilities } from '../engine-capabilities.ts';
import { readManagedMode } from '../persistence/managed-mode.ts';
import { connectorKindLabel, unservedManagedConnectorKinds } from '../persistence/connector-kind-stop.ts';
import { CONNECTOR_SOURCE_KINDS, type ConnectorKind } from '../persistence/connector-kinds.ts';
import { activeWorktreeRefreshes } from '../persistence/worktree-refresh.ts';
import { usableDestination, type DestinationOptions } from './destination.ts';
import { plannedProbeTarget, probeUrl, SERVED_PROBE_WINDOW_MS } from './served-probe.ts';
import { servedCapabilities, storeCapabilities } from '../rust-engine/store-capabilities.ts';
import { rustMultiuserOfBrain } from '../rust-engine/multiuser-switch.ts';
import { evaluateReadiness, type ReadinessVerdict, type ShadowStatus } from './readiness.ts';
import { capabilityReport, estimateWritePause, type CapabilityReport, type WritePauseEstimate } from './capability.ts';
import { swapBlockers, type SwapBlocker } from './gates.ts';
import { policyInForce, READINESS_POLICY, type PolicyInForce, type ReadinessPolicy } from './policy.ts';
import { evidenceEpochChangedError, managedStorageError, refreshUnsettledError, type SwapRefusalReason, type UnsettledRefresh } from './refusals.ts';

/** Environment variables that can select the current engine or its database (names only; values are never read out). */
export const ENGINE_SELECTING_ENV = ['GBRAIN_DATABASE_URL', 'DATABASE_URL', 'GBRAIN_HOME', 'GBRAIN_BRAIN_ID'] as const;

export interface ServiceDefinition {
  /** The file name only, never its content. */
  name: string;
  kind: 'launchd' | 'systemd';
  /** Engine-selecting variable names the definition sets (names only). */
  sets: string[];
  /** The file could not be read, so `sets` is unknown, not empty. */
  unread?: 'read_failed';
}

export interface SwapPlan {
  schema_version: 1;
  to: 'rust';
  from: string;
  verdict: ReadinessVerdict['verdict'];
  /** The refusal a run would give; null when READY. */
  reason: SwapRefusalReason | null;
  /** True when a shadow status document was found for this brain. */
  shadow: boolean;
  criteria: ReadinessVerdict['criteria'];
  missing_fields: string[];
  refreshes: { unsettled: 0; checked: true };
  routes: { env: string[]; services: ServiceDefinition[] };
  disk: { path: string; free_bytes: number | null };
  /** The readiness policy in force for this brain (criterion 1's minimum shadow duration), its hash, the dated
   * override considered (applies or why not) and the brain reference an override binds. */
  policy: { text: string; hash: string; override: PolicyInForce['override']; brain_ref: string | null };
  /** What the Rust engine does not serve that the current engine does. */
  capability_report: CapabilityReport;
  /** The estimated time writes are refused during a run. */
  write_pause: WritePauseEstimate;
  /** What the Rust engine cannot serve for this brain yet; a run refuses while any is listed. */
  blockers: SwapBlocker[];
  /** The way back (not bound by the plan hash): failback's closed loss list, accepted losses, known limits and rules. */
  way_back: WayBack;
  /** Report only, not bound by the plan hash: the lists whose order changes on a non-byte-order Postgres source (D25 A1). */
  collation: CollationReport;
  /** Present only for a managed brain: what managed mode does not yet do on a Rust brain (MANAGED_RUST_LOSSES). */
  managed_known_losses?: string[];
  plan_hash: string;
}

export interface WayBack {
  statement: string;
  accepted_losses: readonly string[];
  /** Null when the primary's schema could not be read; the plan text says so. */
  losses: FailbackLosses | null;
  known_limits: readonly string[];
  /** What remote callers lose on the Rust engine (named losses). */
  remote_limits: readonly string[];
  fingerprint_rule: string;
}

export interface SwapPlanInputs {
  /** The shadow status document (S3); null when no shadow runs for this brain. */
  readShadowStatus?: (engine: BrainEngine) => Promise<ShadowStatus | null>;
  /** The evidence epoch id the shadow's epoch file names now (null: none). Synchronous by type (a value, never a promise),
   * so the re-check after the last storage-mode query cannot wait and nothing can run between it and the verdict. */
  readEpochId?: () => string | null;
  /** Engine-selecting variable names set on this machine (the caller reads the environment, by name only). */
  envNames?: string[];
  services?: ServiceDefinition[];
  disk?: { path: string; free_bytes: number | null };
  now?: Date;
  /**
   * The destination evidence and the resolved multi-user switch (destination.ts). With no switch answer, planEngineSwap
   * resolves it from the environment or the brain's config row; with no evidence the plan stays as it always was.
   */
  destination?: DestinationOptions;
  /** The readiness policy (default: the approved `READINESS_POLICY`); tests pass another. */
  policy?: ReadinessPolicy;
  /** The configured brain has remote MCP (config `remote_mcp`). */
  remoteMcpConfigured?: boolean;
  /** The capabilities the Rust engine serves (default: this build's member table); tests pass another. */
  rustServes?: EngineCapabilities;
  /** Seams for tests only: the wait below is a constant, never a setting. */
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** How long the swap check waits for a moment with every sample settled (a constant, not a knob): it takes the first read with nothing unsettled, and past it reads the busy brain as it is (criterion 5 then says "brain busy"). */
export const SWAP_SETTLE_WAIT_MS = 60_000;
const SETTLE_POLL_MS = 1_000;
const unsettled = (status: ShadowStatus | null): boolean => { const n = status?.write_comparisons?.unresolved_replays; return typeof n === 'number' && n > 0; };

/** Reads the shadow status until nothing in it is unsettled (a lull), at most `SWAP_SETTLE_WAIT_MS`; the last read otherwise. A status with nothing unsettled, or none at all, is returned at once. */
async function readSettledStatus(engine: BrainEngine, deps: SwapPlanInputs): Promise<ShadowStatus | null> {
  if (!deps.readShadowStatus) return null;
  const clock = deps.clock ?? Date.now; const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const start = clock();
  for (;;) {
    const status = await deps.readShadowStatus(engine);
    if (!unsettled(status) || clock() - start >= SWAP_SETTLE_WAIT_MS) return status;
    await sleep(SETTLE_POLL_MS);
  }
}

/** Non-terminal refresh rows (draining, fenced, merged, syncing, recovery_required), through the reader
 * `gbrain sources writer status` uses. A schema that predates the refresh journal has none. */
export async function readUnsettledRefreshes(engine: BrainEngine): Promise<UnsettledRefresh[]> {
  let rows: Array<Record<string, unknown>>;
  try {
    rows = await activeWorktreeRefreshes(engine);
  } catch (error) {
    if (/persistence_worktree_refreshes.*does not exist|relation .* does not exist/i.test(String((error as Error)?.message ?? error))) return [];
    throw error;
  }
  return rows.map(r => ({
    id: String(r.refresh_id), state: String(r.state), source_ids: [...((r.source_ids as string[] | null) ?? [])],
    updated_at: typeof r.updated_at === 'string' ? r.updated_at : null,
    next: typeof r.next === 'string' ? r.next : null,
  }));
}

/** Throws `engine_swap_refused` / `refresh_unsettled` when any refresh row is unfinished (row L7-1). */
export async function assertRefreshesSettled(engine: BrainEngine): Promise<void> {
  const rows = await readUnsettledRefreshes(engine);
  if (rows.length) throw refreshUnsettledError(rows);
}

/**
 * Whether the Rust destination can hold a managed brain: this build's Rust engine serves `managed_persistence` on a store
 * in the destination's mode. A multi-user store serves it on I-5 leases (slice 3); a capability the store withholds in that
 * mode (rust-engine/store-capabilities.ts MULTIUSER_WITHHELD, empty today) refuses the swap again.
 */
export function rustHoldsManagedStorage(destination: DestinationOptions | undefined): boolean {
  if (!servedCapabilities().has('managed_persistence')) return false;
  // The resolved switch (planEngineSwap resolves it when the caller did not); an absent answer counts as off.
  return storeCapabilities({ multiuser: destination?.multiuser === true }).has('managed_persistence');
}

/** Throws `engine_swap_refused` / `managed_storage` when the brain uses managed storage and the Rust destination cannot
 * hold it (rustHoldsManagedStorage). A persistence state that is missing or malformed refuses `storage_error`
 * (readManagedMode), never reads as unmanaged. */
export async function assertNotManaged(engine: BrainEngine, destination?: DestinationOptions): Promise<boolean> {
  const managed = await readManagedMode(engine, { refusal: { subject: 'The engine swap plan', consequence: 'the swap refuses rather than guess whether the brain uses managed storage' } });
  if (managed && !rustHoldsManagedStorage(destination)) throw managedStorageError(servedCapabilities().has('managed_persistence') ? 'multiuser' : 'unsupported');
  return managed;
}

/**
 * What a managed brain loses on a Rust destination today (single-host and multi-user), named in the plan instead of
 * refused. The Rust engine serves managed_persistence in both modes (rust-engine/store-capabilities.ts HELD_FOR_CALLERS and
 * MULTIUSER_WITHHELD are empty), so each raw read a managed write still runs is reachable and is named here, with its
 * RUST_ENGINE.md conflict row. An entry leaves this list in the same commit that closes its row, with its pin in
 * test/engine-swap-managed-storage.test.ts, which also checks this list against the open managed-mode rows of the
 * RUST_ENGINE.md conflict table. Rows 55a, 61a, 64, 74 and 74a are closed, so the list is empty: a managed plan carries
 * the field with no entry, and an unmanaged plan does not carry it. Row 74a's entry comes back only if a connector kind
 * is added that the Rust engine does not serve (persistence/connector-kind-stop.ts).
 */
export const MANAGED_RUST_LOSSES: readonly string[] = unservedManagedConnectorKinds().length > 0 ? [managedConnectorLoss()] : [];

/** Row 74a's text, built from the served set (persistence/connector-kind-stop.ts), so it names exactly the kinds that refuse. */
function managedConnectorLoss(): string {
  const either = (kinds: ConnectorKind[]) => {
    const labels = kinds.map(connectorKindLabel);
    return labels.length < 2 ? labels.join('') : `${labels.slice(0, -1).join(', ')} or ${labels.at(-1)}`;
  };
  const served = CONNECTOR_SOURCE_KINDS.filter(kind => !unservedManagedConnectorKinds().includes(kind));
  return `A managed connector sync of a ${either(unservedManagedConnectorKinds())} source (gbrain sync of that source) stops before it asks the provider for anything (RUST_ENGINE.md conflict row 74a): those kinds still read and write their receipts, items and cursors through raw SQL, so on a Rust brain the sync refuses engine_capability_missing (raw_sql) before the sync lock, the provider and any write (persistence/connector-kind-stop.ts), and nothing is fetched, admitted or written. A ${either(served)} connector source syncs on a Rust brain as on PGLite. PGLite and Postgres run every kind. Owner: lane LM, due 2026-12-18.`;
}

/** The plan hash binds what a run would act on, never volatile readings (time, free space). */
function planHash(p: Omit<SwapPlan, 'plan_hash'>, dest: DestinationOptions | undefined): string {
  const usable = usableDestination(dest);
  // Config evidence that does not count is left out: it is what every switched-on host without a brain server reads,
  // it cannot lift a refusal, and binding it would move the hash of every such plan.
  const d = usable && (usable.source !== 'config' || usable.served) ? usable : null;
  const bound = {
    to: p.to, from: p.from, verdict: p.verdict, reason: p.reason,
    criteria: p.criteria.map(c => [c.n, c.state]), routes: p.routes,
    policy: p.policy.hash, blockers: p.blockers.map(b => b.reason), lost: p.capability_report.lost.map(l => l.capability),
    // Bound only when destination evidence exists and the switch is on, so every other plan hashes as before.
    ...(d ? { destination: { engine: d.engine, brain_id: d.brain_id, served: d.served, multiuser: d.multiuser,
      // Config evidence also binds that it is config-only, the address the run will check and the store brain id the
      // server there must serve, so a plan read before the store changed no longer matches its --expect hash.
      ...(d.source === 'config' ? { source: d.source, listen: d.listen ?? null, store_brain_id: d.store_brain_id ?? null } : {}) } } : {}),
  };
  return createHash('sha256').update(JSON.stringify(bound)).digest('hex').slice(0, 16);
}

/** Builds the read-only plan. Throws `engine_swap_refused` (`managed_storage` when the destination cannot hold a managed brain,
 * `refresh_unsettled`) before reading any criterion. The storage mode is read again after the settled-status wait (up to
 * SWAP_SETTLE_WAIT_MS): managed storage turned on during the wait refuses, so the override's minimum is never granted
 * from the read made before it. That query is the last thing the plan awaits before its verdict. The status (a file)
 * and the storage mode (a row) share no snapshot, so the epoch file is read once more after it, synchronously: a
 * different epoch id refuses `evidence_epoch_changed` (retryable), so the plan never judges a superseded epoch. The
 * verdict is then computed with no wait, from the one status read it judges (the newest it read). */
export async function planEngineSwap(engine: BrainEngine, deps: SwapPlanInputs = {}): Promise<SwapPlan> {
  // One switch answer: a caller that resolved none gets the environment OR this brain's config row (rustMultiuserOfBrain).
  const destination: DestinationOptions = deps.destination?.multiuser !== undefined ? deps.destination
    : { ...deps.destination, multiuser: await rustMultiuserOfBrain(engine) };
  await assertNotManaged(engine, destination);
  await assertRefreshesSettled(engine);
  const status = await readSettledStatus(engine, deps);
  // The brain's identity first, so the storage mode read below is the last thing the plan awaits before its verdict.
  const brainId = await engine.readPersistenceBrainId();
  // The storage mode again, after the settled-status wait (a managed brain gets no override's minimum from the read made
  // before it, and managed storage turned on during the wait refuses when the destination cannot hold it).
  const managed = await assertNotManaged(engine, destination);
  // No await from here to the verdict: the storage mode just read and the epoch id below hold at the verdict.
  if (deps.readEpochId) {
    const before = status?.epoch_id ?? null;
    const after = deps.readEpochId();
    if (after !== before) throw evidenceEpochChangedError(before, after);
  }
  const now = deps.now ?? new Date();
  // The minimum in force for this brain (policy.ts policyInForce): a dated override applies only to a brain that is
  // explicitly unmanaged, and one bound to a brain applies only to that brain.
  const inForce = policyInForce(deps.policy ?? READINESS_POLICY, brainId, now, { managed });
  // An unmanaged brain is the one that can opt in: its shadow must compare every write (criterion 5).
  const readiness = evaluateReadiness(status, now, inForce, { ...destination, optInBrain: managed === false });
  const base: Omit<SwapPlan, 'plan_hash'> = {
    schema_version: 1,
    to: 'rust',
    from: String(engine.kind),
    verdict: readiness.verdict,
    reason: readiness.reason,
    shadow: status !== null,
    criteria: readiness.criteria,
    missing_fields: readiness.missing_fields,
    refreshes: { unsettled: 0, checked: true },
    routes: { env: [...(deps.envNames ?? [])], services: [...(deps.services ?? [])] },
    disk: deps.disk ?? { path: '', free_bytes: null },
    policy: { text: inForce.text, hash: inForce.hash, override: inForce.override, brain_ref: inForce.brain_ref },
    capability_report: capabilityReport(String(engine.kind)),
    write_pause: withServedWait(await estimateWritePause(engine), deps.destination),
    blockers: await swapBlockers(engine, { remoteMcpConfigured: !!deps.remoteMcpConfigured, rustServes: deps.rustServes }),
    way_back: await wayBack(engine),
    collation: collationReport(String(engine.kind), status?.fingerprints?.probe ?? null),
    ...(managed ? { managed_known_losses: [...MANAGED_RUST_LOSSES] } : {}),
  };
  return { ...base, plan_hash: planHash(base, destination) };
}

/**
 * A plan accepted on config evidence (switch on) has a run that waits up to SERVED_PROBE_WINDOW_MS after its switch for
 * the brain server, with the old primary still fenced: those seconds join the write pause. Every other plan is unchanged.
 */
function withServedWait(p: WritePauseEstimate, dest: DestinationOptions | undefined): WritePauseEstimate {
  const target = plannedProbeTarget(usableDestination(dest));
  if (!target) return p;
  const s = SERVED_PROBE_WINDOW_MS / 1000;
  return { ...p, seconds: p.seconds + s, basis: `${p.basis}, then up to ${s} s waiting for the brain server at ${probeUrl(target.listen)}` };
}

async function wayBack(engine: BrainEngine): Promise<WayBack> {
  let losses: FailbackLosses | null = null;
  try { losses = await failbackLosses(engine); } catch { losses = null; }
  return { statement: WAY_BACK_TEXT, accepted_losses: FAILBACK_ACCEPTED_LOSSES, losses, known_limits: FAILBACK_KNOWN_LIMITS, remote_limits: RUST_REMOTE_LIMITS, fingerprint_rule: FINGERPRINT_RULE_TEXT };
}
