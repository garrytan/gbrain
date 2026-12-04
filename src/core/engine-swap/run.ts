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
 * A plan with a served destination also checks the brain server after the switch. For that check the run mints one
 * short-lived probe token in the Rust store after the final check and before the store fence goes up (probe-token.ts;
 * the mint and the removal run as the swap run, the one writer its fence lets through), keeps it in memory only, and
 * removes it once the store fence is lifted, or at once when the probe fails (the token's short expiry is the backstop).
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
import { managedRunGate, rustCarriesManagedMode, type ManagedRunGate } from './plan.ts';
import {
  configNamesStore, probePassed, restoreAuthority, savedDatabaseUrl, switchAuthority, type PreviousAuthority, type RouteProber,
} from './route.ts';
import type { SwapFenceMarker } from '../rust-engine/store.ts';
import { SwapVerifyError, verifyEngines, type Rpc } from './verify.ts';
import { probeTokenName, type ProbeCredential } from './probe-token.ts';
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
   * (engine-swap.ts `defaultStoreFence`); unset, the call goes through `openRust` (tests). */
  storeFence?: (op: 'read' | 'install' | 'accept', runId: string) => Promise<SwapFenceMarker | null>;
  prober: RouteProber;
  /** A plan with a served destination: the probe token the brain server check presents (probe-token.ts). */
  probeCredential?: ProbeCredential;
  /** The brain server the plan bound for the probe; `startRecord` writes it into the record, which a resume reads back. */
  probeTarget?: { listen: string; expectedBrainId: string } | null;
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
async function storeFence(deps: SwapRunDeps, op: 'read' | 'install' | 'accept', runId: string): Promise<SwapFenceMarker | null> {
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
    brain: { key: deps.brainKey, engine: String(deps.primary.kind), database_path: String(deps.config.database_path ?? '') },
    rust_store: deps.rustStore, shadow_dir: deps.shadowDir, state: 'planned', started_at: at, updated_at: at, managed, error: null,
    ...(seedPlanDigest ? { seed_plan_digest: seedPlanDigest } : {}),
    probe_target: deps.probeTarget ? { listen: deps.probeTarget.listen, expectedBrainId: deps.probeTarget.expectedBrainId, plan_hash: planHash } : null,
  };
  writeSwapRecord(deps.recordPath, record, deps.fs ?? REAL_FS);
  return record;
}

/** An error's message for a diagnostic, with any probe token value cut out. */
function scrubbed(error: unknown, token: string | undefined): string {
  const message = (error as Error)?.message ?? String(error);
  return token ? message.split(token).join('[token]') : message;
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
  } catch (error) {
    if (isManagedRefusal(error)) fail(record, deps, record.state, 'managed_storage', 'managed_storage');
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

/** A copy of `value` with the probe token value cut out of every string in it (keys and values alike). */
function scrubbedDeep<T>(value: T, token: string): T {
  if (typeof value === 'string') return value.split(token).join('[token]') as T;
  if (Array.isArray(value)) return value.map(v => scrubbedDeep(v, token)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrubbedDeep(k, token), scrubbedDeep(v, token)])) as T;
  }
  return value;
}

/** Runs (or resumes) `record` to `succeeded`. Throws a typed error at the first state that cannot finish. */
export async function runSwapStates(record: SwapRecord, deps: SwapRunDeps): Promise<SwapRecord> {
  const fs = deps.fs ?? REAL_FS;
  // The probe token lives here only, between its mint and the end of the probe.
  let credential: { token: string } | undefined;
  const mintProbeToken = async (): Promise<string | null> => {
    if (!deps.probeCredential || credential) return null;
    try { credential = await deps.probeCredential.mint(record.run_id); return null; } catch (error) {
      await dropProbeToken();
      return scrubbed(error, undefined);
    }
  };
  const dropProbeToken = async (): Promise<void> => {
    if (!deps.probeCredential) return;
    const token = credential?.token;
    credential = undefined;
    try { await deps.probeCredential.remove(record.run_id); } catch (error) {
      deps.progress?.(`engine swap: the probe token ${probeTokenName(record.run_id)} could not be removed (${scrubbed(error, token)}); it stops working at its expiry within minutes. Revoke it now with gbrain auth revoke "${probeTokenName(record.run_id)}".`);
    }
  };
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
      const rust = await deps.openRust();
      try {
        record.verify = await verifyEngines({ primary: deps.primary, reads: rust.reads, rpc: rust.rpc, dir: deps.shadowDir, intervalRows: deps.intervalRows, seedPlanDigest: record.seed_plan_digest });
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
      const override = deps.routeCheck();
      if (override) { fail(record, deps, state, 'route_override', 'route_override'); throw override; }
      // The probe token is minted before the store fence goes up. The mint runs as the swap run (probe-token.ts), so a
      // run resumed with the store already fenced by this run mints too; a mint that fails stops with the typed
      // probe_token_failed refusal (run --resume: the old engine keeps authority).
      const minted = await mintProbeToken();
      if (minted !== null) {
        fail(record, deps, state, 'probe_token_failed', 'verification_incomplete');
        throw swapRefusal('verification_incomplete', `the run could not create its brain server probe token in the Rust store (${minted}).`,
          'Nothing was switched: the old engine keeps authority and stays fenced. Fix what the message names, then run --resume.');
      }
      try {
        await storeFence(deps, 'install', record.run_id);
      } catch (error) {
        await dropProbeToken();
        fail(record, deps, state, 'store_fence_failed', 'verification_incomplete');
        throw swapRefusal('verification_incomplete', `the Rust store could not be fenced before the switch (${message(error)}).`,
          'Nothing was switched, so the old engine keeps authority and stays fenced. Fix what the error names, then run --resume.');
      }
      deps.onStep?.('store_fenced');
      try {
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
      } catch (error) {
        // The switch could not be recorded (a full disk, say): the token just minted goes now, as the run under its fence.
        await dropProbeToken();
        throw error;
      }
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
        await dropProbeToken();
        fail(record, deps, state, 'store_fence_failed', 'verification_incomplete');
        throw swapRefusal('verification_incomplete', `the Rust store fence could not be read or set (${message(error)}).`,
          'The probe did not run and the run stays switched with the old engine fenced. Fix what the error names, then run --resume.');
      }
      if (marker?.state !== 'accepted') {
        // A resumed run has no token in memory: mint a fresh one (the mint removes any a killed attempt left). It runs as
        // the swap run, so this run's own store fence lets it through; another run's fence refuses it (probe_token_failed).
        const minted = await mintProbeToken();
        if (minted !== null) {
          const what = `the run could not create its brain server probe token in the Rust store (${minted}).`;
          if (record.unfenced_switch) {
            fail(record, deps, state, 'unfenced_switch_probe_failed', 'verification_incomplete');
            throw swapRefusal('verification_incomplete', what,
              'This run was switched by a build without the store fence, so writes may already be on the Rust store and the switch is not undone. The config still names the Rust store and every write stays refused. Fix what the message names, then run --resume.');
          }
          restoreAuthority(recordedPrevious(record, deps), { runDir: swapRunDir(deps.brainKey), runId: record.run_id });
          record.state = 'verified';
          fail(record, deps, 'switched', 'probe_token_failed', 'verification_incomplete');
          throw swapRefusal('verification_incomplete', what,
            'The switch was undone at once, so the old engine keeps authority; both engines stay fenced, so nothing written is lost. Fix what the message names, then run --resume.');
        }
        const presented = credential?.token;
        let result: Awaited<ReturnType<RouteProber>>;
        try { result = await deps.prober(credential); } catch (error) {
          // A probe that throws leaves no answer to judge: the token goes now, before the error leaves the run.
          await dropProbeToken();
          throw presented ? Object.assign(new Error(scrubbed(error, presented)), { code: (error as { code?: unknown })?.code }) : error;
        }
        // The probe's answer carries what the server and the fresh process said (detail, url, ids): cut the token out of
        // every part of it, in case either echoes it back, before it reaches the record, a message or a progress line.
        if (presented) result = scrubbedDeep(result, presented);
        record.probe = { ...result, at: (deps.now?.() ?? new Date()).toISOString() };
        // A passed probe removes the token after the fence is lifted (below); a failed one removes it now, as the swap run
        // under its fence, and the token's expiry is the backstop when the removal fails.
        if (!probePassed(result, deps.rustStore)) await dropProbeToken();
        // A served check runs only after the route probe passed, so a failed one names the brain server's typed reason.
        const served = result.served && !result.served.ok
          ? `the brain server at ${result.served.url} failed the swap check: ${result.served.reason} (${result.served.detail})`
          : null;
        const notOpened = `a fresh process did not open the Rust engine at the store (it saw ${result.effective_engine ?? 'no engine'}${result.ok ? '' : ', probe failed'}).`;
        if (!probePassed(result, deps.rustStore) && record.unfenced_switch) {
          // Writes may have reached the Rust store before this run fenced it: restoring the old engine would strand
          // them. Authority stays on the Rust store, fenced, so nothing more lands until a probe passes.
          fail(record, deps, state, 'unfenced_switch_probe_failed', 'verification_incomplete');
          throw swapRefusal('verification_incomplete', served ? `${served}.` : notOpened,
            'This run was switched by a build without the store fence, so writes may already be on the Rust store and the switch is not undone. The config still names the Rust store and every write stays refused. Fix what the probe names, then run --resume.');
        }
        if (!probePassed(result, deps.rustStore)) {
          // The store fence stays: a writer that reached the Rust store during the wait stays refused until --resume.
          restoreAuthority(recordedPrevious(record, deps), { runDir: swapRunDir(deps.brainKey), runId: record.run_id });
          record.state = 'verified';
          fail(record, deps, 'switched', served ? 'served_probe_failed' : 'route_probe_failed', 'verification_incomplete');
          throw swapRefusal('verification_incomplete', served ? `${served}.` : notOpened,
            'The switch was undone at once, so the old engine keeps authority; both engines stay fenced, so nothing written is lost. Run --resume after fixing what the probe names.');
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
      // The fence is lifted (or this run's was accepted before a kill): the probe token goes now, and a leftover from a
      // killed attempt of this run with it.
      await dropProbeToken();
      // `accepted` is the proof the probe passed: from here the run only finishes, never rolls back.
      await markPrimaryCutover(deps.primary, record.run_id);
      deps.onStep?.('primary_cutover');
      advance(record, deps, 'succeeded');
      continue;
    }
  }
}
