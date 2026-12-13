/**
 * `gbrain engine swap --to rust --yes --expect <hash>` (PR S5b): the persisted states of a swap run
 * (internal/docs/designs/RUST_ENGINE.md "Swap and the way back"), each resumable with `--resume` and visible with `--status`:
 *
 *   planned -> checkpointed  write and verify an immutable recovery checkpoint of the primary;
 *   checkpointed -> fenced   drain, then the database-enforced write fence on the primary (graduation custody);
 *   fenced -> verified       final reconcile, allocators raised, a confirming reconcile, the probe, full digests;
 *   verified -> switched     the write fence on the Rust store, then the authority switch (config), recorded before the probe;
 *   switched -> succeeded    a fresh process resolves the route and confirms the Rust engine at the store; the store fence
 *                            turns `accepted`, then the primary is marked cut over.
 *
 * Every step re-checks what the step before it left (the checkpoint hash, the fence) before it goes on. A failure
 * leaves the run at its last state with a sanitized diagnostic, and authority on the old engine: the switch is undone
 * at once when the probe fails, and success is reported only after the probe passes.
 *
 * The store fence (docs/guides/engine-swap.md#write-fence) refuses every write to the Rust store from before the switch
 * until the probe passes, in every process, so a failed probe and restore lose nothing. A failed probe keeps it (the
 * primary stays fenced too); `--resume` reads it: absent means fence and probe, `fenced` means probe again, `accepted`
 * for this run means the probe passed, so the run finishes and never rolls back. A run a build without the fence left
 * switched may already have writes on the Rust store, so its failed probe keeps the switch (fenced) instead of undoing it.
 */
import { verifyPostgresCheckpoint, writePostgresCheckpoint, type PgTools } from './pg-checkpoint.ts';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../core/engine.ts';
import type { GBrainConfig } from '../../core/config.ts';
import { opError, OperationError } from '../../core/ops/contract.ts';
import { verifyCheckpoint, writeCheckpoint } from './checkpoint.ts';
import { DrainBlockedError, fencePrimary, markPrimaryCutover, primaryFenced } from '../../core/engine-swap/fence.ts';
import {
  readSwapRecord, REAL_FS, swapRunDir, writeSwapRecord, type SwapFs, type SwapRecord, type SwapState,
} from './record.ts';
import { swapRefusal, type SwapRefusalReason } from '../../core/engine-swap/refusals.ts';
import { managedRunGate, rustCarriesManagedMode, type ManagedRunGate } from '../../core/engine-swap/plan.ts';
import {
  configNamesStore, configuredSourceRefusal, probePassed, restoreAuthority, savedDatabaseUrl, switchAuthority, type PreviousAuthority, type RouteProber,
} from './route.ts';
import type { SwapFenceMarker } from '../../core/rust-engine/store.ts';
import { SwapVerifyError, recheckDestination, verifyEngines, type Rpc } from '../../core/engine-swap/verify.ts';
import type { EngineCapabilities } from '../../core/engine-capabilities.ts';
import { assertStillEligible, eligibilityRefusal, eligibleRunGate, remoteMcpConfiguredNow, type EligibilityInputs } from './eligibility.ts';
import type { ReadSource } from '../../shadow/read-pool.ts';

/** The Rust side of state 3: the shadow store's RPC and a read source on the primary. */
export interface RustSide { rpc: Rpc; reads: ReadSource; close(): Promise<void> }

export interface SwapRunDeps {
  /** The connected primary: PGLite (this process holds its writer lock for the whole run) or Postgres. */
  primary: BrainEngine;
  /** A Postgres primary's checkpoint inputs: the database URL pg_dump reads (never stored) and the client tools. */
  postgres?: { url: string; tools?: PgTools };
  config: GBrainConfig;
  brainKey: string;
  shadowDir: string;
  rustStore: string;
  hostId: string;
  openRust: () => Promise<RustSide>;
  /** One store-fence call. Production goes through the store's owner, or opens the store when none runs
   * (engine-swap.ts `defaultStoreFence`); unset, the call goes through `openRust` (tests). With `expectBrainId` the call
   * runs on that brain only and throws a `store_replaced` error (`StoreReplacedError`), with nothing written, on a store
   * that holds another brain (MIG-01). */
  storeFence?: (op: 'read' | 'install' | 'accept', runId: string, expectBrainId?: string) => Promise<SwapFenceMarker | null>;
  /** The brain id of the Rust store at `rustStore`, read through its owner or by opening it (engine-swap.ts `defaultStoreIdentity`). The
   * final verification is bound to it (MIG-01); unset (tests), no identity is recorded or checked. */
  storeIdentity?: () => Promise<string>;
  prober: RouteProber;
  /** Re-checked right before the switch: a refusal when anything still selects the old engine. */
  routeCheck: () => OperationError | null;
  recordPath: string;
  fs?: SwapFs;
  now?: () => Date;
  progress?: (line: string) => void;
  /** Test-only: called as each state is about to start; tests throw here to simulate a kill. */
  beforeState?: (state: SwapState) => void;
  /** Test-only: called after each store-fence and cutover step inside a state; tests throw here to simulate a kill. */
  onStep?: (step: SwapStep) => void;
  intervalRows?: number;
  /** The value of `GBRAIN_SWAP_MANAGED` (read by name); unset falls back to config. The fence step checks managed mode again
   * with it (plan.ts managedRunGate). */
  managedSwapEnv?: string;
  /** What the Rust engine serves (the plan's `rustServes`); unset, this build's own. */
  rustServes?: EngineCapabilities;
  /** Whether a remote MCP server is configured now; unset, read from the config file at each check. */
  remoteMcpConfigured?: () => boolean;
}

/** The steps inside `verified` and `switched` that a kill can fall between. */
export type SwapStep = 'store_fenced' | 'config_published' | 'store_accepted' | 'primary_cutover';

const DIAG = (): string => randomUUID().slice(0, 8);

/** The eligibility inputs, read fresh at each check (never kept from the plan). */
function eligibility(deps: SwapRunDeps): EligibilityInputs {
  return { remoteMcpConfigured: deps.remoteMcpConfigured ? deps.remoteMcpConfigured() : remoteMcpConfiguredNow(), rustServes: deps.rustServes };
}

/** The store at the path holds another brain than the one the final verification compared (MIG-01). */
export class StoreReplacedError extends Error {
  readonly code = 'store_replaced';
  constructor(readonly brainId: string) {
    super('the Rust store at the path holds another brain than the one the final verification compared');
  }
}

const storeReplaced = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 'store_replaced';

/**
 * One store-fence call: `deps.storeFence`, else through the Rust side, closed after. `expectBrainId` (the verified store's
 * id) makes the call refuse a store that holds another brain.
 */
async function storeFence(deps: SwapRunDeps, op: 'read' | 'install' | 'accept', runId: string, expectBrainId?: string): Promise<SwapFenceMarker | null> {
  if (deps.storeFence) return deps.storeFence(op, runId, expectBrainId);
  const rust = await deps.openRust();
  try {
    // Tests only (production always sets `storeFence`): the identity seam is read just before the call, not on the same open store.
    if (expectBrainId !== undefined && deps.storeIdentity) {
      const held = await deps.storeIdentity();
      if (held !== expectBrainId) throw new StoreReplacedError(held);
    }
    return (await rust.rpc<SwapFenceMarker | null>('swapFence', { op, runId })) ?? null;
  } finally {
    await rust.close();
  }
}

/** The authority the switch replaced: the recorded one, else (a kill between the config publish and the record) the
 * record's brain and the route saved for this run. Never the Rust store the config now names. */
export function recordedPrevious(record: SwapRecord, deps: Pick<SwapRunDeps, 'brainKey'>): PreviousAuthority {
  if (record.switch) return record.switch.previous;
  const previous: PreviousAuthority = { engine: record.brain.engine, database_path: record.brain.database_path };
  if (savedDatabaseUrl({ runDir: swapRunDir(deps.brainKey), runId: record.run_id }) !== null) previous.database_url_saved = true;
  return previous;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fail(record: SwapRecord, deps: SwapRunDeps, state: SwapState, code: string, reason: SwapRefusalReason | null): void {
  record.error = { state, code, reason, diagnostic_id: DIAG(), at: (deps.now?.() ?? new Date()).toISOString() };
  record.updated_at = record.error.at;
  writeSwapRecord(deps.recordPath, record, deps.fs ?? REAL_FS);
}

function advance(record: SwapRecord, deps: SwapRunDeps, to: SwapState): void {
  record.state = to;
  record.error = null;
  record.updated_at = (deps.now?.() ?? new Date()).toISOString();
  writeSwapRecord(deps.recordPath, record, deps.fs ?? REAL_FS);
  deps.progress?.(`engine swap: ${to}`);
}

/** A new run record for `planHash`; refuses when a run of this brain is already recorded. `managed` is whether the approved
 * plan read the brain as managed: the run refuses a brain whose mode no longer matches an unmanaged approval. */
export function startRecord(deps: SwapRunDeps, planHash: string, policyHash: string, managed = false, seedPlanDigest?: string): SwapRecord {
  const existing = readSwapRecord(deps.recordPath);
  if (existing && existing.state !== 'succeeded') {
    throw opError('invalid_params', `A swap run (${existing.run_id}) of this brain stopped at ${existing.state}.`,
      'Continue it with gbrain engine swap --to rust --resume, or read it with --status.',
      { docs: 'docs/guides/engine-swap.md#resume', fix: { argv: ['gbrain', 'engine', 'swap', '--to', 'rust', '--resume', '--json'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Continues the recorded run from its last state.' } });
  }
  const at = (deps.now?.() ?? new Date()).toISOString();
  const record: SwapRecord = {
    version: 1, run_id: randomUUID(), plan_hash: planHash, policy_hash: policyHash,
    brain: { key: deps.brainKey, engine: deps.primary.kind, database_path: String(deps.config.database_path ?? '') },
    rust_store: deps.rustStore, shadow_dir: deps.shadowDir, state: 'planned', started_at: at, updated_at: at, managed, error: null,
    ...(seedPlanDigest ? { seed_plan_digest: seedPlanDigest } : {}),
  };
  writeSwapRecord(deps.recordPath, record, deps.fs ?? REAL_FS);
  return record;
}

/**
 * The `checkpointed` step: puts the write fence up and records it. The plan's managed-storage check ran before the
 * approval and the brain can turn managed since, so the fence runs it again (`managedRunGate`): a managed refusal is
 * recorded as `managed_storage` and thrown as it is, and so is the `storage_error` of a missing or malformed persistence state;
 * any other failure is `verification_incomplete`.
 */
async function fenceStep(record: SwapRecord, deps: SwapRunDeps, gate: ManagedRunGate): Promise<void> {
  const state = record.state;
  try {
    const fence = await fencePrimary(deps.primary, record.run_id, { hostId: deps.hostId, config: deps.config, gate: eligibleRunGate(gate, () => eligibility(deps)) });
    record.fence = { tables: fence.tables, drained: fence.drained.length, at: (deps.now?.() ?? new Date()).toISOString() };
  } catch (error) {
    if (isManagedRefusal(error)) {
      fail(record, deps, state, 'managed_storage', 'managed_storage');
      throw error;
    }
    if (eligibilityRefusal(error)) {
      fail(record, deps, state, error.reason, error.reason);
      throw error;
    }
    if (isStorageRefusal(error)) {
      fail(record, deps, state, 'storage_error', null);
      throw error;
    }
    fail(record, deps, state, error instanceof DrainBlockedError ? 'drain_blocked' : 'fence_failed', 'verification_incomplete');
    throw swapRefusal('verification_incomplete', `the write fence could not be put in place (${(error as Error).message}).`,
      'The drain must finish every admitted request before the fence; nothing was copied or switched.');
  }
}

/**
 * With the write fence up (`fenced`, `verified`), checks managed mode again before the final verification and before the
 * switch. A run recorded there by a build without the fence check can hold a managed brain; this build's seed plan does not
 * copy the managed-mode tables, so the run refuses with `managed_storage` and keeps the fence and the old authority.
 */
async function fencedManagedStep(record: SwapRecord, deps: SwapRunDeps, gate: ManagedRunGate): Promise<void> {
  try {
    await gate(deps.primary, 'fenced');
    // Access eligibility is asked again before the final verification and before the switch. A switch this run already
    // published (the config names the store) is past refusing: it is recovered, never abandoned half way.
    if (!(record.state === 'verified' && configNamesStore(deps.rustStore))) await assertStillEligible(deps.primary, eligibility(deps));
  } catch (error) {
    if (isManagedRefusal(error)) fail(record, deps, record.state, 'managed_storage', 'managed_storage');
    else if (eligibilityRefusal(error)) fail(record, deps, record.state, error.reason, error.reason);
    else if (isStorageRefusal(error)) fail(record, deps, record.state, 'storage_error', null);
    throw error;
  }
}

/** Access eligibility once more after the under-fence destination comparison, the last awaited step before the publish: a remote
 * caller or token added while the store was compared must not be switched over. Recorded like `fencedManagedStep` does. */
async function lateEligibilityStep(record: SwapRecord, deps: SwapRunDeps): Promise<void> {
  try {
    await assertStillEligible(deps.primary, eligibility(deps));
  } catch (error) {
    if (eligibilityRefusal(error)) fail(record, deps, record.state, error.reason, error.reason);
    else if (isStorageRefusal(error)) fail(record, deps, record.state, 'storage_error', null);
    throw error;
  }
}

function isManagedRefusal(error: unknown): boolean {
  return error instanceof OperationError && error.code === 'engine_swap_refused' && error.reason === 'managed_storage';
}

/** The typed `storage_error` of a missing or malformed persistence state (readManagedMode): kept as it is, with its fix. */
function isStorageRefusal(error: unknown): boolean {
  return error instanceof OperationError && error.code === 'storage_error';
}

/**
 * The destination equality a `verified` run owes before the switch (MIG-01). The final verification ran with the Rust store
 * open to writers, so the switch may only publish what still digests equal. Before the store fence is ours, a mismatch is
 * still repairable: the run goes back to `fenced`, where the reconcile runs again. Under the fence nothing can repair it (the
 * fence refuses the reconcile too), so the run stops at `verified`, fenced, with the old engine in authority.
 */
async function destinationStep(record: SwapRecord, deps: SwapRunDeps, underFence: boolean): Promise<void> {
  const rust = await deps.openRust();
  try {
    await recheckDestination({ reads: rust.reads, rpc: rust.rpc }, record.verify);
  } catch (error) {
    const reason: SwapRefusalReason = error instanceof SwapVerifyError ? error.reason : 'verification_incomplete';
    const detail = error instanceof SwapVerifyError ? error.message : 'the Rust store did not answer';
    if (!underFence) record.state = 'fenced';
    fail(record, deps, 'verified', error instanceof SwapVerifyError ? reason : 'verify_failed', reason);
    throw swapRefusal(reason, `the Rust store no longer matches the final verification (${detail}).`, underFence
      ? 'The store changed while it was being fenced; nothing was switched. The old engine keeps authority and both engines stay fenced; the diagnostics are kept in the run record.'
      : 'Nothing was fenced on the store or switched. The run went back to the fenced step: --resume reconciles and verifies the store again.');
  } finally {
    await rust.close();
  }
}

/**
 * The store the run publishes or finishes on must be the one the final verification compared (MIG-01): a store replaced at the
 * same path since has other contents nobody compared, and no fence marker of this run. Refuses with the run where it is.
 * `next` is what the user does about it.
 */
async function storeIdentityStep(record: SwapRecord, deps: SwapRunDeps, next: string, backToFenced = false): Promise<void> {
  const want = record.verify?.store?.brain_id;
  if (want === undefined || !deps.storeIdentity) return;
  let now: string;
  try {
    now = await deps.storeIdentity();
  } catch {
    fail(record, deps, record.state, 'verify_failed', 'verification_incomplete');
    throw swapRefusal('verification_incomplete', 'the Rust store did not answer when its identity was checked.', next);
  }
  if (now !== want) throw storeReplacedRefusal(record, deps, next, backToFenced);
}

/** The next step for a store replaced before the switch: the run goes back to the fenced step, so --resume verifies the store at the path again. */
const REPLACED_BEFORE_SWITCH = 'Nothing was switched, so the old engine keeps authority and stays fenced. The run went back to the fenced step: --resume verifies the store at the path again.';

/**
 * Records a store replaced since the final verification and returns the refusal. Before anything is switched the run goes
 * back to `fenced` (`backToFenced`), so a resume verifies the store at the path again instead of refusing the same store
 * forever; after the switch it stays where it is until the verified store is back.
 */
function storeReplacedRefusal(record: SwapRecord, deps: SwapRunDeps, next: string, backToFenced: boolean): OperationError {
  const state = record.state;
  if (backToFenced) record.state = 'fenced';
  fail(record, deps, state, 'store_replaced', 'verification_incomplete');
  return swapRefusal('verification_incomplete', 'the Rust store at the path is not the one the final verification compared.', next);
}

/**
 * True when the run went back to `fenced` because the store at the path was replaced (MIG-01), and the store the final
 * verification compared is back at the path. That verification stands: the store may already carry this run's fence, which
 * refuses the verification's own writes, and the `verified` step compares the store again, read-only, before the switch.
 */
async function verifiedStoreIsBack(record: SwapRecord, deps: SwapRunDeps): Promise<boolean> {
  const want = record.verify?.store?.brain_id;
  if (record.error?.code !== 'store_replaced' || want === undefined || !deps.storeIdentity) return false;
  return (await deps.storeIdentity().catch(() => null)) === want;
}

/** The final verification, bound to the store that answered it: its identity is read before and after, and a store that changed in between is no verification. */
async function verifyBoundToStore(record: SwapRecord, deps: SwapRunDeps, rust: RustSide): Promise<NonNullable<SwapRecord['verify']>> {
  const before = await deps.storeIdentity?.();
  const verify = await verifyEngines({ primary: deps.primary, reads: rust.reads, rpc: rust.rpc, dir: deps.shadowDir, intervalRows: deps.intervalRows, seedPlanDigest: record.seed_plan_digest });
  if (before === undefined) return verify;
  if ((await deps.storeIdentity!()) !== before) throw new SwapVerifyError('verification_incomplete', 'the Rust store was replaced while it was being verified');
  return { ...verify, store: { brain_id: before } };
}

/**
 * `verified` -> `switched`. A config that already names the Rust store means an earlier attempt (or a build without the store
 * fence) published the switch: the store fence marker is read BEFORE anything is installed, and a missing marker is recorded
 * (`unfenced_switch`) first, so no failed probe ever restores the old engine over writes the store may hold (MIG-02, the same
 * rule `switched` applies). Otherwise the destination is compared before the marker (repairable) and again under it (MIG-01).
 */
async function verifiedStep(record: SwapRecord, deps: SwapRunDeps, fs: SwapFs): Promise<void> {
  const state = record.state;
  const override = deps.routeCheck();
  if (override) { fail(record, deps, state, 'route_override', 'route_override'); throw override; }
  const published = configNamesStore(deps.rustStore);
  // The config can be repointed at another brain while this one verified: refuse before anything is fenced or published.
  const moved = published ? null : configuredSourceRefusal(deps.config);
  if (moved) { fail(record, deps, state, 'configured_source_changed', 'brain_in_use'); throw moved; }
  const want = record.verify?.store?.brain_id;
  const replacedNext = published
    ? 'The config already names the store at the path, and nothing was fenced or accepted on it. Put the verified store back, then run --resume.'
    : REPLACED_BEFORE_SWITCH;
  let ours = false;
  try {
    const marker = await storeFence(deps, 'read', record.run_id, want);
    ours = marker?.run_id === record.run_id;
    if (published && !ours && !record.unfenced_switch) {
      record.unfenced_switch = { at: (deps.now?.() ?? new Date()).toISOString() };
      record.updated_at = record.unfenced_switch.at;
      writeSwapRecord(deps.recordPath, record, fs);
    }
  } catch (error) {
    if (storeReplaced(error)) throw storeReplacedRefusal(record, deps, replacedNext, !published);
    fail(record, deps, state, 'store_fence_failed', 'verification_incomplete');
    throw swapRefusal('verification_incomplete', `the Rust store fence could not be read (${message(error)}).`,
      'Nothing was installed or switched, so the old engine keeps authority and stays fenced. Fix what the error names, then run --resume.');
  }
  if (!published && !ours) await destinationStep(record, deps, false);
  try {
    await storeFence(deps, 'install', record.run_id, want);
  } catch (error) {
    if (storeReplaced(error)) throw storeReplacedRefusal(record, deps, replacedNext, !published);
    fail(record, deps, state, 'store_fence_failed', 'verification_incomplete');
    throw swapRefusal('verification_incomplete', `the Rust store could not be fenced before the switch (${message(error)}).`,
      'Nothing was switched, so the old engine keeps authority and stays fenced. Fix what the error names, then run --resume.');
  }
  deps.onStep?.('store_fenced');
  if (!published) {
    await destinationStep(record, deps, true);
    await lateEligibilityStep(record, deps);
  }
  await storeIdentityStep(record, deps, replacedNext, !published);
  const saved = { runDir: swapRunDir(deps.brainKey), runId: record.run_id };
  const at = (deps.now?.() ?? new Date()).toISOString();
  if (published) {
    // A kill after the config was published and before `switched` was recorded: the switch already happened.
    record.switch = { previous: recordedPrevious(record, deps), at: record.switch?.at ?? at };
  } else {
    // The same check runs again on the file this read publishes over, so a change after the check above is refused too.
    try {
      switchAuthority(deps.rustStore, saved, (previous) => {
        record.switch = { previous, at };
        record.updated_at = at;
        writeSwapRecord(deps.recordPath, record, fs);
      }, deps.config);
    } catch (error) {
      // A refusal after the journal write means nothing was published: the run is not switched, so the journal entry goes.
      const brainMoved = error instanceof OperationError && error.reason === 'brain_in_use';
      if (brainMoved || eligibilityRefusal(error)) delete record.switch;
      if (brainMoved) fail(record, deps, state, 'configured_source_changed', 'brain_in_use');
      else if (eligibilityRefusal(error)) fail(record, deps, state, error.reason, error.reason);
      throw error;
    }
    deps.onStep?.('config_published');
  }
  advance(record, deps, 'switched');
}

/** Runs (or resumes) `record` to `succeeded`. Throws a typed error at the first state that cannot finish. */
export async function runSwapStates(record: SwapRecord, deps: SwapRunDeps): Promise<SwapRecord> {
  const fs = deps.fs ?? REAL_FS;
  // One managed-mode gate per invocation, so the Rust seed plan is asked at most once.
  const gate = managedRunGate(deps.managedSwapEnv, async () => {
    const rust = await deps.openRust();
    try { return await rustCarriesManagedMode(rust.rpc); } finally { await rust.close(); }
  }, record.managed === true);
  for (;;) {
    const state = record.state;
    if (state === 'succeeded') return record;
    deps.beforeState?.(state);
    if (state === 'planned') {
      const path = join(swapRunDir(deps.brainKey), `checkpoint-${record.run_id}.${deps.postgres ? 'dump' : 'tar'}`);
      // A file here was never recorded (the run stopped before `checkpointed`), so nothing trusts it: replace it.
      rmSync(path, { force: true });
      try {
        record.checkpoint = deps.postgres
          ? await writePostgresCheckpoint(deps.primary, path, { url: deps.postgres.url, tools: deps.postgres.tools })
          : await writeCheckpoint(deps.primary, path, fs);
      } catch (error) {
        fail(record, deps, state, 'checkpoint_failed', 'verification_incomplete');
        throw swapRefusal('verification_incomplete', `the recovery checkpoint could not be written and verified (${(error as Error).message}).`,
          'No write fence is in place and nothing changed on the primary. Free space or fix the path, then run --resume.');
      }
      advance(record, deps, 'checkpointed');
      continue;
    }
    if (!record.checkpoint) throw new Error('the run record has no checkpoint');
    const cp = record.checkpoint;
    try { await (cp.format === 'pg_dump_custom' ? verifyPostgresCheckpoint({ ...cp, format: 'pg_dump_custom' }) : verifyCheckpoint(cp)); } catch (error) {
      fail(record, deps, state, 'checkpoint_changed', 'verification_incomplete');
      throw swapRefusal('verification_incomplete', `the recovery checkpoint no longer verifies (${(error as Error).message}).`,
        'A checkpoint that changed after it was written is never trusted. The primary keeps authority.');
    }
    if (state === 'checkpointed') {
      await fenceStep(record, deps, gate);
      advance(record, deps, 'fenced');
      continue;
    }
    if (!(await primaryFenced(deps.primary, record.run_id))) {
      fail(record, deps, state, 'fence_missing', 'verification_incomplete');
      throw swapRefusal('verification_incomplete', 'the write fence on the primary is gone.', 'Without the fence a write could land after the final digest. Run --resume from the fence step.');
    }
    if (state === 'fenced' || state === 'verified') await fencedManagedStep(record, deps, gate);
    if (state === 'fenced') {
      if (await verifiedStoreIsBack(record, deps)) {
        advance(record, deps, 'verified');
        continue;
      }
      const rust = await deps.openRust();
      try {
        record.verify = await verifyBoundToStore(record, deps, rust);
      } catch (error) {
        const reason: SwapRefusalReason = error instanceof SwapVerifyError ? error.reason : 'verification_incomplete';
        fail(record, deps, state, error instanceof SwapVerifyError ? reason : 'verify_failed', reason);
        throw swapRefusal(reason, `the final verification stopped: ${error instanceof SwapVerifyError ? error.message : 'the Rust store did not answer'}.`,
          'The primary keeps authority and stays fenced; the diagnostics are kept in the run record.');
      } finally {
        await rust.close();
      }
      advance(record, deps, 'verified');
      continue;
    }
    if (state === 'verified') {
      await verifiedStep(record, deps, fs);
      continue;
    }
    if (state === 'switched') {
      const replacedNext = 'Nothing was fenced or accepted on the store at the path, and the run stays switched with the old engine fenced. Put the verified store back, then run --resume.';
      const want = record.verify?.store?.brain_id;
      await storeIdentityStep(record, deps, replacedNext);
      let marker: SwapFenceMarker | null;
      try {
        marker = await storeFence(deps, 'read', record.run_id, want);
        // A run recorded switched by a build without the store fence has no marker for this run, so a writer may have
        // reached the store since the switch. Record that first (so every later resume knows), then fence, so the probe
        // wait is fenced too. Another run's live fence refuses here.
        if (marker?.run_id !== record.run_id) {
          if (!record.unfenced_switch) {
            record.unfenced_switch = { at: (deps.now?.() ?? new Date()).toISOString() };
            record.updated_at = record.unfenced_switch.at;
            writeSwapRecord(deps.recordPath, record, fs);
          }
          marker = await storeFence(deps, 'install', record.run_id, want);
        }
      } catch (error) {
        if (storeReplaced(error)) throw storeReplacedRefusal(record, deps, replacedNext, false);
        fail(record, deps, state, 'store_fence_failed', 'verification_incomplete');
        throw swapRefusal('verification_incomplete', `the Rust store fence could not be read or set (${message(error)}).`,
          'The probe did not run and the run stays switched with the old engine fenced. Fix what the error names, then run --resume.');
      }
      if (marker?.state !== 'accepted') {
        const probe = await deps.prober();
        record.probe = { ...probe, at: (deps.now?.() ?? new Date()).toISOString() };
        if (!probePassed(probe, deps.rustStore) && record.unfenced_switch) {
          // Writes may have reached the Rust store before this run fenced it: restoring the old engine would strand
          // them. Authority stays on the Rust store, fenced, so nothing more lands until a probe passes.
          fail(record, deps, state, 'unfenced_switch_probe_failed', 'verification_incomplete');
          throw swapRefusal('verification_incomplete', `a fresh process did not open the Rust engine at the store (it saw ${probe.effective_engine ?? 'no engine'}${probe.ok ? '' : ', probe failed'}).`,
            'This run was switched by a build without the store fence, so writes may already be on the Rust store and the switch is not undone. The config still names the Rust store and every write stays refused. Fix what the probe names, then run --resume.');
        }
        if (!probePassed(probe, deps.rustStore)) {
          // The store fence stays: a writer that reached the Rust store during the wait stays refused until --resume.
          restoreAuthority(recordedPrevious(record, deps), { runDir: swapRunDir(deps.brainKey), runId: record.run_id });
          record.state = 'verified';
          fail(record, deps, 'switched', 'route_probe_failed', 'verification_incomplete');
          throw swapRefusal('verification_incomplete', `a fresh process did not open the Rust engine at the store (it saw ${probe.effective_engine ?? 'no engine'}${probe.ok ? '' : ', probe failed'}).`,
            'The switch was undone at once, so the old engine keeps authority; both engines stay fenced, so nothing written is lost. Run --resume after fixing what the probe names.');
        }
        try {
          await storeFence(deps, 'accept', record.run_id, want);
        } catch (error) {
          if (storeReplaced(error)) throw storeReplacedRefusal(record, deps, replacedNext, false);
          fail(record, deps, state, 'store_fence_failed', 'verification_incomplete');
          throw swapRefusal('verification_incomplete', `the probe passed but the Rust store fence could not be lifted (${message(error)}).`,
            'The config names the Rust store and every write stays refused. Run --resume: it probes again and lifts the fence.');
        }
        deps.onStep?.('store_accepted');
      }
      // `accepted` is the proof the probe passed: from here the run only finishes, never rolls back.
      await markPrimaryCutover(deps.primary, record.run_id);
      deps.onStep?.('primary_cutover');
      advance(record, deps, 'succeeded');
      continue;
    }
  }
}
