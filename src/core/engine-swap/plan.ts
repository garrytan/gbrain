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
import { isRustBrain } from '../shared-skills/rust-publication.ts';
import { connectorKindLabel, unservedManagedConnectorKinds } from '../persistence/connector-kind-stop.ts';
import { CONNECTOR_SOURCE_KINDS, type ConnectorKind } from '../persistence/connector-kinds.ts';
import { activeWorktreeRefreshes } from '../persistence/worktree-refresh.ts';
import { usableDestination, type DestinationOptions } from './destination.ts';
import { OLDER_SERVER_PROBE_LOSS, plannedProbeTarget, probeUrl, SERVED_PROBE_WINDOW_MS } from './served-probe.ts';
import { evaluateReadiness, type GapEvidence, type ReadinessVerdict, type ShadowStatus } from './readiness.ts';
import { seedBlock, type GapEvidenceReader, type SwapSeedBlock } from './seed-gap-recheck.ts';
import { servedCapabilities, storeCapabilities } from '../rust-engine/store-capabilities.ts';
import { rustMultiuserOfBrain } from '../rust-engine/multiuser-switch.ts';
import type { SeedPlan } from '../rust-engine/store.ts';
import type { Rpc } from './verify.ts';
import { capabilityReport, estimateWritePause, type CapabilityReport, type WritePauseEstimate } from './capability.ts';
import { swapBlockers, type SwapBlocker } from './gates.ts';
import { policyInForce, READINESS_POLICY, type PolicyInForce, type ReadinessPolicy } from './policy.ts';
import { evidenceEpochChangedError, managedStorageError, refreshUnsettledError, type ManagedRefusalStage, type SwapRefusalReason, type UnsettledRefresh } from './refusals.ts';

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
  /** Seed completion, the plan's own gap count (fresh, or the seed's numbers when that count failed) and the named
   * losses the seed brings (seed-gap-recheck.ts). Not bound by the plan hash: criterion 1's state carries the gap verdict. */
  seed: SwapSeedBlock;
  /** Present only when the run will check a brain server, not bound by the plan hash: what that check cannot do. */
  served_probe_known_losses?: string[];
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
  /** The fresh gap count on the primary (seed-gap-recheck.ts freshGapEvidence). Absent or failing, criterion 1 is missing. */
  readGapEvidence?: GapEvidenceReader;
  /** The value of `GBRAIN_SWAP_MANAGED` (the caller reads the environment, by name only); unset falls back to config. */
  managedSwapEnv?: string;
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
export function rustHoldsManagedStorage(destination?: DestinationOptions): boolean {
  if (!servedCapabilities().has('managed_persistence')) return false;
  // The resolved switch (planEngineSwap resolves it when the caller did not); an absent answer counts as off.
  return storeCapabilities({ multiuser: destination?.multiuser === true }).has('managed_persistence');
}

/** The managed-swap switch: config key and environment variable. Off by default. */
export const MANAGED_SWAP_CONFIG_KEY = 'engine.swap.managed';
export const MANAGED_SWAP_ENV = 'GBRAIN_SWAP_MANAGED';
const SWITCH_ON = new Set(['1', 'true', 'on', 'yes']);

/** Where the effective switch value came from: the environment variable (set, even empty), the stored config key, or neither. */
export type ManagedSwapSwitchSource = 'env' | 'config' | 'default';

/**
 * The managed-swap switch in effect: `GBRAIN_SWAP_MANAGED` whenever it is set (an empty value counts, and reads as off), else
 * config `engine.swap.managed`. On only for 1, true, on or yes. `gbrain config get engine.swap.managed` shows the stored value
 * only; the refusal names the source that decided. The variable is protected from a checkout's `.env` (env-trust.ts).
 */
export async function managedSwapSwitch(engine: BrainEngine, envValue: string | undefined): Promise<{ on: boolean; source: ManagedSwapSwitchSource }> {
  const stored = envValue === undefined ? await engine.getConfig(MANAGED_SWAP_CONFIG_KEY) : null;
  const raw = envValue ?? stored;
  const source: ManagedSwapSwitchSource = envValue !== undefined ? 'env' : stored !== null && stored !== undefined ? 'config' : 'default';
  return { on: raw !== null && raw !== undefined && SWITCH_ON.has(raw.trim().toLowerCase()), source };
}

/** Whether the managed-swap switch is on (managedSwapSwitch). */
export async function managedSwapSwitchOn(engine: BrainEngine, envValue: string | undefined): Promise<boolean> {
  return (await managedSwapSwitch(engine, envValue)).on;
}

/** The sources a writer binding claims at their current incarnation (the claim classic sync refuses, engine-sql/sources.ts
 * SOURCE_CLAIMED_SQL), in id order. A Rust brain has no bindings table and claims none. */
const CLAIMED_SOURCES_SQL = `SELECT s.id FROM sources s
  WHERE EXISTS(SELECT 1 FROM persistence_source_bindings b WHERE b.source_id=s.id AND b.source_incarnation=s.incarnation)
  ORDER BY s.id COLLATE "C"`;
export async function readClaimedSources(engine: BrainEngine): Promise<string[]> {
  if (isRustBrain(engine)) return [];
  // No fallback on error: this read also runs inside the fence transaction, where a caught Postgres error would abort it.
  const rows = await engine.executeRaw<{ id: string }>(CLAIMED_SOURCES_SQL);
  return rows.map(r => String(r.id));
}

/**
 * Throws `engine_swap_refused` / `managed_storage` when the brain uses managed storage and either this build's Rust engine
 * cannot hold it (rustHoldsManagedStorage) or the managed-swap switch is off (managedSwapSwitch). A persistence state that is
 * missing or malformed refuses `storage_error` (readManagedMode), never reads as unmanaged. The swap reads a brain as managed
 * when the mode row is on, or when it is off and a writer claims a source (readClaimedSources): the swap copies neither, and
 * a claim lost on the cutover would let classic sync run on a claimed source. Inside the fence transaction (`lock`, which
 * runs `READ COMMITTED`: fence.ts fencePrimary) both reads come after the fence's table locks, so a claim committed before
 * them is seen and refuses with the fence rolled back, and the fence refuses any claim after that.
 */
export interface ManagedUse { enabled: boolean; claimed: readonly string[] }
export async function assertNotManaged(engine: BrainEngine, managedSwapEnv?: string, stage: ManagedRefusalStage = 'plan', lock?: 'share', destination?: DestinationOptions): Promise<ManagedUse | null> {
  const enabled = await readManagedMode(engine, { lock, refusal: { subject: 'The engine swap plan', consequence: 'the swap refuses rather than guess whether the brain uses managed storage' } });
  const claimed = await readClaimedSources(engine);
  if (!enabled && claimed.length === 0) return null;
  const why = { stage, enabled, claimed };
  if (!rustHoldsManagedStorage(destination)) throw managedStorageError('unserved', why);
  const sw = await managedSwapSwitch(engine, managedSwapEnv);
  if (!sw.on) throw managedStorageError('switch_off', { ...why, source: sw.source });
  return { enabled, claimed };
}

/** The managed-mode tables a swap must carry to the Rust store before a managed brain may cut over: every persistence table
 * except `persistence_graduation` (the fence's own custody row, which stays on the primary). The mode row alone is not enough:
 * the writer routes a source through its source binding, worktree and host binding, and a pending request keeps its receipt.
 * The Rust seed plan names every relation the cutover copies and then digests (verify.ts). Pinned to the schema by
 * test/engine-swap-managed-storage.test.ts. */
export const MANAGED_MODE_RELATIONS: readonly string[] = [
  'persistence_brain', 'persistence_consumers', 'persistence_counters', 'persistence_effects', 'persistence_host_bindings',
  'persistence_local_writers', 'persistence_requests', 'persistence_source_bindings', 'persistence_topology_changes',
  'persistence_worktree_refreshes', 'persistence_worktrees', 'persistence_writer_protocols',
];

/** Whether the Rust store's seed plan copies every managed-mode table (MANAGED_MODE_RELATIONS). */
export async function rustCarriesManagedMode(rpc: Rpc): Promise<boolean> {
  const plan = await rpc<SeedPlan>('seedPlan', {}, 30_000);
  const carried = new Set(plan.relations.map(r => r.relation));
  return MANAGED_MODE_RELATIONS.every(name => carried.has(name));
}

/** When the run checks managed mode: before the drain, inside the transaction that puts the write fence up, and with the
 * fence already up (`fenced`: before the final verification and before the switch, so a run recorded at `fenced` or
 * `verified` by a build without this check is checked on resume). */
export type ManagedGatePhase = 'before_drain' | 'in_fence' | 'fenced';
export type ManagedRunGate = (engine: BrainEngine, phase: ManagedGatePhase) => Promise<void>;

/**
 * The run's managed-mode check (fence.ts fencePrimary). The plan check runs before the approval, so a brain can turn managed
 * between the plan and the fence; this check runs again before the drain and inside the fence transaction, after the fence
 * triggers lock every table, so the mode it reads is the mode the copy carries. Inside the fence it reads the mode row `FOR
 * SHARE`: on a connection whose default isolation is REPEATABLE READ the transaction's snapshot predates the trigger locks,
 * and a locking read of a row changed since then fails the transaction instead of reading the old mode. A managed brain
 * passes only when this build serves managed mode, the switch is on, the approved plan read the brain as managed
 * (`approvedManaged`, the run record's `managed`), and the Rust seed plan copies the managed-mode tables (asked once per run
 * invocation, before the drain or with the fence up; a brain that turned managed inside the fence was never asked, and refuses).
 */
export function managedRunGate(managedSwapEnv: string | undefined, carries: () => Promise<boolean>, approvedManaged = false): ManagedRunGate {
  let carried: boolean | null = null;
  return async (engine, phase) => {
    const stage = phase === 'fenced' ? 'fenced' : 'run';
    const use = await assertNotManaged(engine, managedSwapEnv, stage, phase === 'in_fence' ? 'share' : undefined);
    if (!use) return;
    if (!approvedManaged) throw managedStorageError('not_approved', { stage, ...use });
    if (carried === null && phase !== 'in_fence') carried = await carries();
    if (carried !== true) throw managedStorageError('not_carried', { stage, ...use });
  };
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

/** The plan hash binds what a run would act on and the readiness policy in force (`PolicyInForce.hash`: an override
 * applying or expiring changes it), never volatile readings (time, free space). */
function planHash(p: Omit<SwapPlan, 'plan_hash' | 'seed'>, dest: DestinationOptions | undefined): string {
  const usable = usableDestination(dest);
  // Config evidence that does not count is left out: it is what every switched-on host without a brain server reads,
  // it cannot lift a refusal, and binding it would move the hash of every such plan.
  const d = usable && (usable.source !== 'config' || usable.served) ? usable : null;
  const bound = {
    to: p.to, from: p.from, verdict: p.verdict, reason: p.reason,
    criteria: p.criteria.map(c => [c.n, c.state]), routes: p.routes,
    policy: p.policy.hash, blockers: p.blockers.map(b => b.reason), lost: p.capability_report.lost.map(l => l.capability),
    // A managed plan binds its mode and losses, so an unmanaged preview's hash never approves a managed run (an unmanaged
    // plan's hash is unchanged).
    ...(p.managed_known_losses ? { managed: true, managed_losses: p.managed_known_losses } : {}),
    // Bound only when destination evidence exists and the switch is on, so every other plan hashes as before.
    ...(d ? { destination: { engine: d.engine, brain_id: d.brain_id, served: d.served, multiuser: d.multiuser,
      // Config evidence also binds that it is config-only, the address the run will check and the store brain id the
      // server there must serve, so a plan read before the store changed no longer matches its --expect hash.
      ...(d.source === 'config' ? { source: d.source, listen: d.listen ?? null, store_brain_id: d.store_brain_id ?? null } : {}) } } : {}),
  };
  return createHash('sha256').update(JSON.stringify(bound)).digest('hex').slice(0, 16);
}

/** Builds the read-only plan. Throws `engine_swap_refused` (`managed_storage` when this build's Rust engine cannot hold a managed brain or the managed-swap switch is off, `refresh_unsettled`) before reading any criterion.
 * The storage mode is read again after the settled-status wait (up to SWAP_SETTLE_WAIT_MS) and after every other await
 * the plan makes: managed storage turned on during the wait refuses (or, where a managed brain may swap, it reads as
 * managed), so the override's minimum is never granted from the read made before it. That query is the last thing the
 * plan awaits. The status (a file) and the storage mode (a row) share no snapshot, so the epoch file is read once more
 * after it, synchronously: a different epoch id refuses `evidence_epoch_changed` (retryable), so the plan never judges a
 * superseded epoch. The verdict is then computed with no wait, from the one status read it judges (the newest it read). */
export async function planEngineSwap(engine: BrainEngine, deps: SwapPlanInputs = {}): Promise<SwapPlan> {
  // One switch answer: a caller that resolved none gets the environment OR this brain's config row (rustMultiuserOfBrain).
  const destination: DestinationOptions = deps.destination?.multiuser !== undefined ? deps.destination
    : { ...deps.destination, multiuser: await rustMultiuserOfBrain(engine) };
  await assertNotManaged(engine, deps.managedSwapEnv, 'plan', undefined, destination);
  await assertRefreshesSettled(engine);
  const status = await readSettledStatus(engine, deps);
  const seed = await seedBlock(engine, status?.seed, deps.readGapEvidence);
  const evidence: GapEvidence = seed.gaps.source === 'fresh'
    ? { source: 'fresh', total: seed.gaps.total ?? 0, summary: Object.entries(seed.gaps.by_gap).map(([g, n]) => `${g} ${n}`).join(', '), observed_at: seed.gaps.observed_at ?? '' }
    : { source: 'unknown', error: seed.gaps.fresh_error ?? 'unknown' };
  const brainId = await engine.readPersistenceBrainId();
  const capability_report = capabilityReport(String(engine.kind));
  const write_pause = await estimateWritePause(engine);
  const blockers = await swapBlockers(engine, { remoteMcpConfigured: !!deps.remoteMcpConfigured, rustServes: deps.rustServes });
  const way_back = await wayBack(engine);
  const managedNow = await assertNotManaged(engine, deps.managedSwapEnv, 'plan', undefined, destination);
  // No await from here to the return: the storage mode just read and the epoch id below hold at the verdict.
  if (deps.readEpochId) {
    const before = status?.epoch_id ?? null;
    const after = deps.readEpochId();
    if (after !== before) throw evidenceEpochChangedError(before, after);
  }
  const now = deps.now ?? new Date();
  // The minimum in force for this brain, from the managed mode just read: the override never applies to a managed brain.
  const inForce = policyInForce(deps.policy ?? READINESS_POLICY, brainId, now, { managed: managedNow !== null });
  // An unmanaged brain is the one that can opt in: its shadow must compare every write (criterion 5).
  const readiness = evaluateReadiness(status, now, inForce, evidence, { ...destination, optInBrain: managedNow === null });
  const base: Omit<SwapPlan, 'plan_hash' | 'seed'> = {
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
    capability_report,
    write_pause: withServedWait(write_pause, deps.destination),
    blockers,
    way_back,
    collation: collationReport(String(engine.kind), status?.fingerprints?.probe ?? null),
    ...(managedNow ? { managed_known_losses: [...MANAGED_RUST_LOSSES] } : {}),
    ...(plannedProbeTarget(usableDestination(deps.destination)) ? { served_probe_known_losses: [OLDER_SERVER_PROBE_LOSS] } : {}),
  };
  return { ...base, seed, plan_hash: planHash(base, destination) };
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
