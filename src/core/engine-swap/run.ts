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
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { verifyCheckpoint, writeCheckpoint } from './checkpoint.ts';
import { DrainBlockedError, fencePrimary, markPrimaryCutover, primaryFenced } from './fence.ts';
import {
  readSwapRecord, REAL_FS, swapRunDir, writeSwapRecord, type SwapFs, type SwapRecord, type SwapState,
} from './record.ts';
import { swapRefusal, type SwapRefusalReason } from './refusals.ts';
import { managedLossesDigest, managedRunGate, type ManagedRunGate } from './plan.ts';
import {
  CarryError, carryAndVerifyManaged, dropManagedTracking, managedCarryPlanDigest, precopyManaged, readManagedCarryPlan, withholdManagedMode,
  type CarryDeps, type ManagedCarryPlan,
} from './managed-carry.ts';
import {
  configNamesStore, probePassed, restoreAuthority, savedDatabaseUrl, switchAuthority, type PreviousAuthority, type RouteProber,
} from './route.ts';
import type { SwapFenceMarker } from '../rust-engine/store.ts';
import { SwapVerifyError, verifyEngines, type Rpc } from './verify.ts';
import type { ReadSource } from '../../shadow/read-pool.ts';
import { readSeedRecord } from '../../shadow/seed.ts';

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
   * (engine-swap.ts `defaultStoreFence`); unset, the call goes through `openRust` (tests). */
  storeFence?: (op: 'read' | 'install' | 'accept' | 'release', runId: string) => Promise<SwapFenceMarker | null>;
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
}

/** The steps inside `verified` and `switched` that a kill can fall between. */
export type SwapStep = 'store_fenced' | 'config_published' | 'store_accepted' | 'primary_cutover';

const DIAG = (): string => randomUUID().slice(0, 8);

/** One store-fence call: `deps.storeFence`, else through the Rust side, closed after. */
async function storeFence(deps: SwapRunDeps, op: 'read' | 'install' | 'accept' | 'release', runId: string): Promise<SwapFenceMarker | null> {
  if (deps.storeFence) return deps.storeFence(op, runId);
  const rust = await deps.openRust();
  try {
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
export function startRecord(deps: SwapRunDeps, planHash: string, policyHash: string, managed = false, seedPlanDigest?: string, managedLosses?: readonly string[]): SwapRecord {
  const existing = readSwapRecord(deps.recordPath);
  if (existing && existing.state !== 'succeeded') {
    throw opError('invalid_params', `A swap run (${existing.run_id}) of this brain stopped at ${existing.state}.`,
      'Continue it with gbrain engine swap --to rust --resume, or read it with --status.',
      { docs: 'docs/guides/engine-swap.md#resume', fix: { argv: ['gbrain', 'engine', 'swap', '--to', 'rust', '--resume', '--json'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Continues the recorded run from its last state.' } });
  }
  const at = (deps.now?.() ?? new Date()).toISOString();
  const record: SwapRecord = {
    version: 1, run_id: randomUUID(), plan_hash: planHash, policy_hash: policyHash,
    brain: { key: deps.brainKey, engine: String(deps.primary.kind), database_path: String(deps.config.database_path ?? '') },
    rust_store: deps.rustStore, shadow_dir: deps.shadowDir, state: 'planned', started_at: at, updated_at: at, managed, error: null,
    ...(seedPlanDigest ? { seed_plan_digest: seedPlanDigest } : {}),
    ...(managed && managedLosses ? { managed_approval: { plan_hash: planHash, losses_digest: managedLossesDigest(managedLosses), at } } : {}),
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
    const fence = await fencePrimary(deps.primary, record.run_id, { hostId: deps.hostId, config: deps.config, gate });
    record.fence = { tables: fence.tables, drained: fence.drained.length, at: (deps.now?.() ?? new Date()).toISOString() };
  } catch (error) {
    if (isManagedRefusal(error)) {
      fail(record, deps, state, 'managed_storage', 'managed_storage');
      throw error;
    }
    if (isStorageRefusal(error)) {
      fail(record, deps, state, 'storage_error', null);
      throw error;
    }
    if (error instanceof CarryError) {
      // A carry precondition the fence transaction found (the shared skill publication): the fence rolled back with it.
      fail(record, deps, state, error.code, 'verification_incomplete');
      throw swapRefusal('verification_incomplete', `the managed carry stopped: ${error.message}.`, carryConsequence(state));
    }
    fail(record, deps, state, error instanceof DrainBlockedError ? 'drain_blocked' : 'fence_failed', 'verification_incomplete');
    throw swapRefusal('verification_incomplete', `the write fence could not be put in place (${(error as Error).message}).`,
      `The drain must finish every admitted request before the fence; nothing was copied or switched.${giveUp(record)}`);
  }
}

/**
 * With the write fence up (`fenced`, `verified`), checks managed mode again before the final verification and before the
 * switch. A run recorded there by a build without the fence check can hold a managed brain; this build's seed plan does not
 * copy the managed-mode tables, so the run refuses with `managed_storage` and keeps the fence and the old authority.
 */
async function fencedManagedStep(record: SwapRecord, deps: SwapRunDeps, gate: ManagedRunGate): Promise<void> {
  await managedStep(record, deps, () => gate(deps.primary, 'fenced'));
}

/** Runs one managed-mode check and records its refusal: `managed_storage` for a managed refusal, `storage_error` (with no
 * refusal reason) for a missing or malformed persistence state, and the code of a managed carry step that could not finish
 * (managed-carry.ts CarryError) as `verification_incomplete`. Any other error is thrown as it is. */
async function managedStep(record: SwapRecord, deps: SwapRunDeps, check: () => Promise<void>): Promise<void> {
  try {
    await check();
  } catch (error) {
    if (isManagedRefusal(error)) fail(record, deps, record.state, 'managed_storage', 'managed_storage');
    else if (isStorageRefusal(error)) fail(record, deps, record.state, 'storage_error', null);
    else if (error instanceof CarryError) {
      fail(record, deps, record.state, error.code, 'verification_incomplete');
      throw swapRefusal('verification_incomplete', `the managed carry stopped: ${error.message}.`, carryConsequence(record.state));
    }
    throw error;
  }
}

/** The way out a managed run's refusal before the switch names: its change tracking records every write until --abort or a
 * finished run removes it. An unmanaged run's advice is unchanged. */
function giveUp(record: SwapRecord): string {
  return record.managed === true ? ' To give the run up instead, run gbrain engine swap --to rust --abort.' : '';
}

/** What a stopped managed carry leaves, by the state it stopped in. */
function carryConsequence(state: SwapState): string {
  return state === 'checkpointed'
    ? 'The run stopped before the write fence: nothing was switched and the brain keeps its current engine. Fix what the error names, then run --resume; the copy continues where it stopped. To give the run up instead, run gbrain engine swap --to rust --abort.'
    : 'The primary keeps authority and stays fenced; nothing was switched. Fix what the error names, then run --resume. If it cannot be fixed behind the fence, give the run up: gbrain engine swap --to rust --abort drops the write fence and the change tracking, and the old engine keeps the brain.';
}

/** The managed carry plan the gate read this invocation; a managed run whose gate read none cannot carry. */
function carryPlanOf(gate: ManagedRunGate): ManagedCarryPlan {
  const plan = gate.carryPlan();
  if (!plan) throw new CarryError('carry_plan_unreadable', 'the run has no managed carry plan from the Rust store');
  return plan;
}

/** Runs one managed carry step with the Rust side open, the record saved after each batch. */
async function carryStep(record: SwapRecord, deps: SwapRunDeps, gate: ManagedRunGate,
  step: (d: CarryDeps, plan: ManagedCarryPlan) => Promise<void>): Promise<void> {
  await managedStep(record, deps, async () => {
    const plan = carryPlanOf(gate);
    let rust: RustSide;
    try { rust = await deps.openRust(); } catch (error) {
      throw new CarryError('carry_store_unavailable', `the Rust store could not be opened for the managed carry (${message(error)})`);
    }
    try {
      await step({
        primary: deps.primary, rpc: rust.rpc, runId: record.run_id, seedId: readSeedRecord(deps.shadowDir)?.seed_id ?? null, now: () => deps.now?.() ?? new Date(), progress: deps.progress,
        save: () => { record.updated_at = (deps.now?.() ?? new Date()).toISOString(); writeSwapRecord(deps.recordPath, record, deps.fs ?? REAL_FS); },
      }, plan);
    } catch (error) {
      if (error instanceof CarryError || isManagedRefusal(error) || isStorageRefusal(error)) throw error;
      throw storeCarryRefusal(error);
    } finally {
      await rust.close();
    }
  });
}

/**
 * A store refusal of a carry call as a `CarryError`: the store's carry reason (`carry_consumer_live`,
 * `carry_entry_mismatch`, ...) becomes the code, with the relation and column it names; any other error is `carry_failed`.
 */
function storeCarryRefusal(error: unknown): CarryError {
  const e = error as { reason?: unknown; relation?: unknown; column?: unknown };
  const reason = typeof e?.reason === 'string' && /^carry_[a-z_]{1,40}$/.test(e.reason) ? e.reason : null;
  if (!reason) return new CarryError('carry_failed', message(error));
  const at = typeof e.relation === 'string' ? ` (${e.relation}${typeof e.column === 'string' ? `.${e.column}` : ''})` : '';
  return new CarryError(reason, `${message(error)}: ${reason}${at}`);
}

/** Whether the record holds a managed carry verified for the plan the gate read this invocation. */
function carryVerifiedFor(record: SwapRecord, gate: ManagedRunGate): boolean {
  const plan = gate.carryPlan();
  const verified = record.managed_carry?.verified;
  return plan !== null && verified !== undefined && verified.plan_digest === managedCarryPlanDigest(plan);
}

function isManagedRefusal(error: unknown): boolean {
  return error instanceof OperationError && error.code === 'engine_swap_refused' && error.reason === 'managed_storage';
}

/** The typed `storage_error` of a missing or malformed persistence state (readManagedMode): kept as it is, with its fix. */
function isStorageRefusal(error: unknown): boolean {
  return error instanceof OperationError && error.code === 'storage_error';
}

/** Runs (or resumes) `record` to `succeeded`. Throws a typed error at the first state that cannot finish. */
export async function runSwapStates(record: SwapRecord, deps: SwapRunDeps): Promise<SwapRecord> {
  const fs = deps.fs ?? REAL_FS;
  // One managed-mode gate per invocation, so the Rust store's managed carry plan is asked at most once.
  const gate = managedRunGate(deps.managedSwapEnv, async () => {
    let rust: RustSide;
    try { rust = await deps.openRust(); } catch (error) {
      throw new CarryError('carry_plan_unreadable', `the Rust store could not be opened to read its managed carry plan (${message(error)})`);
    }
    try { return await readManagedCarryPlan(rust.rpc); } finally { await rust.close(); }
  }, record.managed === true);
  const managed = record.managed === true;
  for (;;) {
    const state = record.state;
    if (state === 'succeeded') return record;
    deps.beforeState?.(state);
    if (state === 'planned') {
      await managedStep(record, deps, () => gate(deps.primary, 'before_checkpoint'));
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
          `No write fence is in place and nothing changed on the primary. Free space or fix the path, then run --resume.${giveUp(record)}`);
      }
      advance(record, deps, 'checkpointed');
      continue;
    }
    if (!record.checkpoint) throw new Error('the run record has no checkpoint');
    const cp = record.checkpoint;
    try { await (cp.format === 'pg_dump_custom' ? verifyPostgresCheckpoint({ ...cp, format: 'pg_dump_custom' }) : verifyCheckpoint(cp)); } catch (error) {
      fail(record, deps, state, 'checkpoint_changed', 'verification_incomplete');
      throw swapRefusal('verification_incomplete', `the recovery checkpoint no longer verifies (${(error as Error).message}).`,
        `A checkpoint that changed after it was written is never trusted. The primary keeps authority.${giveUp(record)}`);
    }
    if (state === 'checkpointed') {
      // A run killed after its fence committed but before its record said so skips the pre-copy: the carry behind the fence
      // copies everything, and the fence step below refuses or records the fence that is up.
      if (managed && !(await primaryFenced(deps.primary, record.run_id))) {
        // The managed pre-copy runs before the drain, with the change tracking on, so the fence waits only for the delta.
        await managedStep(record, deps, () => gate(deps.primary, 'before_drain'));
        await carryStep(record, deps, gate, (d, plan) => precopyManaged(d, record, plan));
      }
      await fenceStep(record, deps, gate);
      advance(record, deps, 'fenced');
      continue;
    }
    if (!(await primaryFenced(deps.primary, record.run_id))) {
      fail(record, deps, state, 'fence_missing', 'verification_incomplete');
      throw swapRefusal('verification_incomplete', 'the write fence on the primary is gone.', `Without the fence a write could land after the final digest. Run --resume from the fence step.${giveUp(record)}`);
    }
    if (state === 'fenced' || state === 'verified') await fencedManagedStep(record, deps, gate);
    if (state === 'verified' && managed && !configNamesStore(deps.rustStore) && !carryVerifiedFor(record, gate)) {
      // A managed run is switched only on a carry verified for the store's current managed carry plan. A record from an
      // earlier attempt or another build (or one whose switch was undone after a failed probe) is verified again: lift
      // this run's store fence, which a carry write may not cross, and go back to `fenced`. The config does not name the
      // Rust store, so nothing reached it since the fence went up.
      try {
        await storeFence(deps, 'release', record.run_id);
      } catch (error) {
        fail(record, deps, state, 'store_fence_failed', 'verification_incomplete');
        throw swapRefusal('verification_incomplete', `the Rust store fence could not be lifted to verify the managed carry again (${message(error)}).`,
          `Nothing was switched, so the old engine keeps authority and stays fenced. Fix what the error names, then run --resume${managed ? ', or give the run up with gbrain engine swap --to rust --abort' : ''}.`);
      }
      record.state = 'fenced';
      writeSwapRecord(deps.recordPath, record, fs);
      deps.progress?.('engine swap: the managed carry is verifying again behind the write fence');
      continue;
    }
    if (state === 'fenced') {
      // The mode record goes into the Rust store only after the final reconcile, whose repairs its guard would refuse.
      // The carry's finish left this run's own write fence up (so no native write follows the verification); the final
      // reconcile below writes seed-trust rows with no run scope, and a resume after a failed carry would find them refused.
      // The release is idempotent, and it refuses an accepted fence, which never takes a passed probe back.
      if (managed) {
        try { await storeFence(deps, 'release', record.run_id); } catch (error) {
          fail(record, deps, state, 'store_fence_failed', 'verification_incomplete');
          throw swapRefusal('verification_incomplete', `the Rust store fence could not be lifted before the final verification (${message(error)}).`,
            'Nothing was switched, so the old engine keeps authority and stays fenced. Fix what the error names, then run --resume, or give the run up with gbrain engine swap --to rust --abort.');
        }
      }
      if (managed) await carryStep(record, deps, gate, d => withholdManagedMode(d));
      const rust = await deps.openRust();
      try {
        record.verify = await verifyEngines({ primary: deps.primary, reads: rust.reads, rpc: rust.rpc, dir: deps.shadowDir, intervalRows: deps.intervalRows, seedPlanDigest: record.seed_plan_digest });
      } catch (error) {
        const reason: SwapRefusalReason = error instanceof SwapVerifyError ? error.reason : 'verification_incomplete';
        // A managed run pinned to another build's seed plan has a way on: approving the plan again takes this build's
        // (src/commands/engine-swap.ts resumeRecord). An unmanaged run keeps the message it always had.
        const repin = managed && error instanceof SwapVerifyError && error.kind === 'seed_plan_changed';
        fail(record, deps, state, repin ? 'seed_plan_changed' : error instanceof SwapVerifyError ? reason : 'verify_failed', reason);
        throw swapRefusal(reason, `the final verification stopped: ${error instanceof SwapVerifyError ? error.message : 'the Rust store did not answer'}.`,
          repin
            ? `The primary keeps authority and stays fenced. Read the plan (gbrain engine swap --to rust --plan), then approve it for this run with gbrain engine swap --to rust --resume --expect <plan hash>: the run then verifies against this build's seed plan.${managed ? ' To give the run up instead, run gbrain engine swap --to rust --abort.' : ''}`
            : `The primary keeps authority and stays fenced; the diagnostics are kept in the run record.${managed ? ' If the verification cannot pass, give the run up: gbrain engine swap --to rust --abort drops the write fence and the old engine keeps the brain.' : ''}`);
      } finally {
        await rust.close();
      }
      if (managed) await carryStep(record, deps, gate, (d, plan) => carryAndVerifyManaged(d, record, plan));
      advance(record, deps, 'verified');
      continue;
    }
    if (state === 'verified') {
      const override = deps.routeCheck();
      if (override) { fail(record, deps, state, 'route_override', 'route_override'); throw override; }
      try {
        await storeFence(deps, 'install', record.run_id);
      } catch (error) {
        fail(record, deps, state, 'store_fence_failed', 'verification_incomplete');
        throw swapRefusal('verification_incomplete', `the Rust store could not be fenced before the switch (${message(error)}).`,
          `Nothing was switched, so the old engine keeps authority and stays fenced. Fix what the error names, then run --resume.${giveUp(record)}`);
      }
      deps.onStep?.('store_fenced');
      const saved = { runDir: swapRunDir(deps.brainKey), runId: record.run_id };
      const at = (deps.now?.() ?? new Date()).toISOString();
      if (configNamesStore(deps.rustStore)) {
        // A kill after the config was published and before `switched` was recorded: the switch already happened.
        record.switch = { previous: recordedPrevious(record, deps), at: record.switch?.at ?? at };
      } else {
        switchAuthority(deps.rustStore, saved, (previous) => {
          record.switch = { previous, at };
          record.updated_at = at;
          writeSwapRecord(deps.recordPath, record, fs);
        });
        deps.onStep?.('config_published');
      }
      advance(record, deps, 'switched');
      continue;
    }
    if (state === 'switched') {
      let marker: SwapFenceMarker | null;
      try {
        marker = await storeFence(deps, 'read', record.run_id);
        // A run recorded switched by a build without the store fence has no marker for this run, so a writer may have
        // reached the store since the switch. Record that first (so every later resume knows), then fence, so the probe
        // wait is fenced too. Another run's live fence refuses here.
        if (marker?.run_id !== record.run_id) {
          if (!record.unfenced_switch) {
            record.unfenced_switch = { at: (deps.now?.() ?? new Date()).toISOString() };
            record.updated_at = record.unfenced_switch.at;
            writeSwapRecord(deps.recordPath, record, fs);
          }
          marker = await storeFence(deps, 'install', record.run_id);
        }
      } catch (error) {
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
            `The switch was undone at once, so the old engine keeps authority; both engines stay fenced, so nothing written is lost. Run --resume after fixing what the probe names.${giveUp(record)}`);
        }
        try {
          await storeFence(deps, 'accept', record.run_id);
        } catch (error) {
          fail(record, deps, state, 'store_fence_failed', 'verification_incomplete');
          throw swapRefusal('verification_incomplete', `the probe passed but the Rust store fence could not be lifted (${message(error)}).`,
            'The config names the Rust store and every write stays refused. Run --resume: it probes again and lifts the fence.');
        }
        deps.onStep?.('store_accepted');
      }
      // `accepted` is the proof the probe passed: from here the run only finishes, never rolls back.
      await markPrimaryCutover(deps.primary, record.run_id);
      deps.onStep?.('primary_cutover');
      // The change tracking is not read once the primary is cut over, and it writes a row for every write of the old engine
      // (a failback's included): it is removed before the run is reported finished, and a run that cannot remove it stays
      // switched, so --resume removes it and finishes.
      if (managed) {
        try { await dropManagedTracking(deps.primary, record.run_id); } catch (error) {
          fail(record, deps, state, 'carry_tracking_drop_failed', 'verification_incomplete');
          throw swapRefusal('verification_incomplete', `the managed carry's change tracking could not be removed from the old engine (${message(error)}).`,
            'The Rust engine has authority and the swap is done but for this. Fix what the error names, then run --resume: it removes the tracking and finishes.');
        }
      }
      advance(record, deps, 'succeeded');
      continue;
    }
  }
}
