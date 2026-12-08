/**
 * `engine_swap_refused` (D15): the recovery table and the builders for `gbrain engine swap`.
 *
 * Every reason has one row: its registry class and exit, the measured blocker, the authority state, side effects, the
 * next step, a read-only verify, a retry bound and a guide anchor (docs/guides/engine-swap.md). The CLI, doctor and a
 * later `--resume` build refusals here so each reason renders one way on every surface (test/engine-swap-refusals.test.ts).
 */
import type { Action, ErrorClass } from '../agent-output.ts';
import { opError, type OperationError } from '../ops/contract.ts';

export const SWAP_GUIDE = 'docs/guides/engine-swap.md';

export const SWAP_REFUSAL_REASONS = [
  'refresh_unsettled',
  'managed_storage',
  'no_shadow',
  'not_ready',
  'multiple_writer_hosts',
  'writer_coverage_unknown',
  'team_brain',
  'follower_behind',
  'digest_mismatch',
  'route_override',
  'host_access_unbound',
  'host_access_changed',
  'fingerprint_semantics_differ',
  'folder_rules_unserved',
  'remote_access_unserved',
  'shared_publication_unadopted',
  'brain_in_use',
  'verification_incomplete',
  'checkpoint_unavailable',
  'failback_unavailable',
  'failback_mismatch',
  'evidence_epoch_changed',
] as const;
export type SwapRefusalReason = typeof SWAP_REFUSAL_REASONS[number];

export interface SwapRecoveryRow {
  class: ErrorClass;
  exit: number;
  /** What was measured that refused the swap. */
  blocker: string;
  /** Where authority is after the refusal. */
  authority: string;
  side_effects: string;
  /** The kind of next step an agent takes (agent operator contract v1). */
  next: 'run' | 'ask_user' | 'wait' | 'report' | 'tell_user_to_run';
  /** How often a retry is worth it. */
  retry: string;
  anchor: string;
}

const KEPT = 'The current engine keeps authority; nothing was written.';
const NONE = 'None: the plan and every refusal before a run are read only.';

/** The recovery table (RUST_ENGINE.md "Errors"); test/engine-swap-refusals.test.ts checks every row and anchor. */
export const SWAP_RECOVERY: Readonly<Record<SwapRefusalReason, SwapRecoveryRow>> = {
  refresh_unsettled: { class: 'retryable', exit: 1, blocker: 'A worktree refresh row is draining, fenced, merged, syncing or recovery_required. The Rust engine resumes no refresh, so a carried row would fence its sources for good (row L7-1).', authority: KEPT, side_effects: NONE, next: 'run', retry: 'Once per refresh, after `gbrain sources refresh <id> --resume` (or `--abandon`, with the user) settles it.', anchor: `${SWAP_GUIDE}#refresh_unsettled` },
  managed_storage: { class: 'consent', exit: 3, blocker: 'The brain uses managed storage (`persistence_brain.enabled` is true, or a writer claims a source through `persistence_source_bindings`) and either the Rust engine of this build does not serve managed mode, the managed-swap switch (`engine.swap.managed` / `GBRAIN_SWAP_MANAGED=1`, off by default) is off, or the Rust store\'s managed carry plan does not carry every managed-mode table. Swapping without the managed carry would leave the brain unmanaged on Rust.', authority: KEPT, side_effects: NONE, next: 'ask_user', retry: 'Never on a timer. Keep managed storage on: the brain stays on its current engine until the user turns the switch on and a build whose Rust store carries managed mode runs the swap. Turning managed storage off does not make the swap safe, because an unmanaged swap does not carry the deletion review holds managed storage keeps.', anchor: `${SWAP_GUIDE}#managed_storage` },
  no_shadow: { class: 'consent', exit: 3, blocker: 'No shadow runs for this brain, so there is no readiness evidence: `gbrain engine shadow status` has no shadow directory for it.', authority: KEPT, side_effects: NONE, next: 'ask_user', retry: 'Only after the user seeds and starts a shadow (`gbrain engine shadow seed`, then `gbrain engine shadow start`) and it has run for the readiness window.', anchor: `${SWAP_GUIDE}#no_shadow` },
  not_ready: { class: 'caller', exit: 1, blocker: 'A readiness criterion is failing or has no evidence; the plan lists each one.', authority: KEPT, side_effects: NONE, next: 'report', retry: 'Never on a timer: keep shadowing and read the plan again when the shadow report changes. There is no override.', anchor: `${SWAP_GUIDE}#not_ready` },
  multiple_writer_hosts: { class: 'consent', exit: 3, blocker: 'Durable writer observations show writers on more than one machine in the last 7 days.', authority: KEPT, side_effects: NONE, next: 'ask_user', retry: 'Only after the user changes the topology. A brain with writers on more than one machine stays on Postgres until the Rust server phase passes the D17 bar (D19).', anchor: `${SWAP_GUIDE}#multiple_writer_hosts` },
  writer_coverage_unknown: { class: 'consent', exit: 3, blocker: 'A write path has no writer observation, or no observation window exists yet.', authority: KEPT, side_effects: NONE, next: 'ask_user', retry: 'Only after every writer runs a build that records observations and 7 days have passed.', anchor: `${SWAP_GUIDE}#writer_coverage_unknown` },
  team_brain: { class: 'consent', exit: 3, blocker: 'The brain is a mounted team brain, not a personal brain.', authority: KEPT, side_effects: NONE, next: 'ask_user', retry: 'Never: the preview swaps personal brains only.', anchor: `${SWAP_GUIDE}#team_brain` },
  follower_behind: { class: 'retryable', exit: 1, blocker: 'The shadow follower has lag, a queue, or an invalid coverage watermark; the plan names the watermark\'s reason and the last seal\'s (for example `writes_since_verified`: a session wrote after its last full pass, so its close did not seal; `config_differs`: the shadow copy\'s settings differ from the brain\'s, so the copy cannot seal).', authority: KEPT, side_effects: NONE, next: 'wait', retry: 'Up to 3 times, 60 s apart, reading the shadow status; then report.', anchor: `${SWAP_GUIDE}#follower_behind` },
  digest_mismatch: { class: 'unavailable', exit: 1, blocker: 'The final relation digests or sequence checks differ between the engines.', authority: 'The old engine keeps authority; diagnostics are kept.', side_effects: 'The run stops before the switch; the fence and diagnostics stay.', next: 'report', retry: 'Never blindly: report the diagnostics first.', anchor: `${SWAP_GUIDE}#digest_mismatch` },
  route_override: { class: 'consent', exit: 3, blocker: 'An environment variable or service definition still selects the current engine.', authority: KEPT, side_effects: NONE, next: 'ask_user', retry: 'Once, after the user removes the named override.', anchor: `${SWAP_GUIDE}#route_override` },
  host_access_unbound: { class: 'consent', exit: 3, blocker: 'An observed writer host has no credential for the shadow host.', authority: KEPT, side_effects: NONE, next: 'ask_user', retry: 'Once per host, after the user binds a credential.', anchor: `${SWAP_GUIDE}#host_access_unbound` },
  host_access_changed: { class: 'consent', exit: 3, blocker: 'A host would read something different through its planned credential.', authority: KEPT, side_effects: NONE, next: 'ask_user', retry: 'Only with the separate access approval (`--accept-access-change --expect <hash>`).', anchor: `${SWAP_GUIDE}#host_access_changed` },
  fingerprint_semantics_differ: { class: 'unavailable', exit: 1, blocker: 'The fingerprint probe failed: collation or server semantics differ between the engines.', authority: KEPT, side_effects: NONE, next: 'report', retry: 'Never until the engine or the source host changes.', anchor: `${SWAP_GUIDE}#fingerprint_semantics_differ` },
  folder_rules_unserved: { class: 'unavailable', exit: 1, blocker: 'The brain has folder rules (.gbrain/access.yml or access rule rows). The Rust engine cannot yet edit them (gbrain access rule add, rm, revert and import refuse on Rust), so a swapped brain could not change who reads what.', authority: KEPT, side_effects: NONE, next: 'report', retry: 'Never until a release serves access rule edits on Rust (row 32b-2).', anchor: `${SWAP_GUIDE}#folder_rules_unserved` },
  remote_access_unserved: { class: 'unavailable', exit: 1, blocker: 'The brain has an access token, an OAuth client or remote MCP. The swap does not move a brain with remote callers yet: the Rust engine checks bearer tokens, but some remote fact reads refuse by name (RUST_ENGINE.md row 32e-b-5).', authority: KEPT, side_effects: NONE, next: 'report', retry: 'Never until a release lifts this gate. For a brain with an OAuth client, also not until Rust keeps refresh-token families (row OA-1).', anchor: `${SWAP_GUIDE}#remote_access_unserved` },
  shared_publication_unadopted: { class: 'unavailable', exit: 1, blocker: 'The brain enables shared skill publication, but a live source with a local path has no active worktree owner registered at writer protocol 2. The Rust store opens the one publication flag only when every such source has one, so the swap would turn off a publication the primary allows.', authority: KEPT, side_effects: NONE, next: 'report', retry: 'After the owners are registered (or the source is archived) on the old engine; then read the plan again.', anchor: `${SWAP_GUIDE}#shared_publication_unadopted` },
  brain_in_use: { class: 'retryable', exit: 1, blocker: 'Another process (a gbrain serve, a shadow-serving process or a running command) holds the brain or its Rust store.', authority: KEPT, side_effects: NONE, next: 'tell_user_to_run', retry: 'Once, after the user stops that process.', anchor: `${SWAP_GUIDE}#brain_in_use` },
  verification_incomplete: { class: 'unavailable', exit: 1, blocker: 'The final verification could not prove the engines equal: a reconcile pass failed or repaired rows, the allocators or the fingerprint probe did not pass, or the checkpoint no longer matches its digest.', authority: 'The old engine keeps authority; the write fence stays and diagnostics are kept.', side_effects: 'The run stopped at its last persisted state; --status shows it and --resume retries the step.', next: 'run', retry: 'Up to 3 times with --resume; then report the diagnostics.', anchor: `${SWAP_GUIDE}#verification_incomplete` },
  checkpoint_unavailable: { class: 'unavailable', exit: 1, blocker: 'The recovery checkpoint of a Postgres brain cannot be taken: pg_dump is missing or older than the server, or the disk under the gbrain home has less free space than the database.', authority: KEPT, side_effects: 'None: the check runs before the checkpoint, the fence or any write.', next: 'tell_user_to_run', retry: 'Once, after the user installs pg_dump at the server\'s version or newer, or frees the space named.', anchor: `${SWAP_GUIDE}#checkpoint_unavailable` },
  failback_unavailable: { class: 'caller', exit: 1, blocker: 'There is no finished swap to undo: the swap run record is missing or not succeeded, the config does not name the Rust engine, the old primary does not record this run at cutover, or a read call failback needs cannot return every row (a source removed on Rust, a full open-loop bucket), or a managed brain does not meet a managed precondition (managed_not_drained, managed_identity_changed, managed_publication_changed, managed_source_identity, managed_unbounded, managed_export_unserved), or the managed copy stopped on an error.', authority: 'Authority stays where it is (normally the Rust engine); nothing was written before the checks, and a managed copy that stopped keeps the rows it wrote on the fenced old primary.', side_effects: 'None: failback checks this before any write.', next: 'report', retry: 'Never on a timer: read `gbrain engine swap --status` first.', anchor: `${SWAP_GUIDE}#failback_unavailable` },
  failback_mismatch: { class: 'unavailable', exit: 1, blocker: 'After the copy, a read call returned a different answer on the old primary than on the Rust engine (a page part, a fact, an open loop, a config key or a source), or a managed relation differed (code failback_managed_mismatch, the relation is named), so the copy cannot be proved complete.', authority: 'The Rust engine keeps authority; the old primary stays fenced and holds the partial copy.', side_effects: 'Rows were written to the fenced old primary only; no client reads them.', next: 'run', retry: 'Once: run the failback plan again (a write on Rust during the copy is the usual cause); report a second mismatch.', anchor: `${SWAP_GUIDE}#failback_mismatch` },
  evidence_epoch_changed: { class: 'retryable', exit: 1, blocker: 'A new shadow evidence epoch opened while the plan was read (between the settled shadow status and the last storage-mode check), so the readiness evidence the plan read is no longer current.', authority: KEPT, side_effects: NONE, next: 'run', retry: 'Up to 3 times, right away: read the plan again; if the epoch keeps changing, report it.', anchor: `${SWAP_GUIDE}#evidence_epoch_changed` },
};

export function planArgv(): string[] { return ['gbrain', 'engine', 'swap', '--to', 'rust', '--plan', '--json']; }

const PLAN_VERIFY = { argv: planArgv() };

/** One unsettled refresh row, as `readUnsettledRefreshes` returns it. */
export interface UnsettledRefresh {
  id: string;
  state: string;
  source_ids: string[];
  updated_at: string | null;
  /** The next step `gbrain sources writer status` gives for this refresh. */
  next: string | null;
}

/** `engine_swap_refused` / `refresh_unsettled`: checked before any readiness criterion (row L7-1). */
export function refreshUnsettledError(rows: readonly UnsettledRefresh[]): OperationError {
  const row = SWAP_RECOVERY.refresh_unsettled;
  const list = rows.map(r => `${r.id} (${r.state}; sources ${r.source_ids.join(', ') || 'none'})`).join('; ');
  const first = rows[0]?.source_ids[0];
  const why = `${rows.length} worktree refresh row(s) are not finished: ${list}. The Rust engine does not resume a worktree refresh, so a row carried into a Rust store would fence its sources with no resume and no log. Finish or abandon each refresh first, as the write journal is drained first.`;
  const fix: Action = first
    ? { argv: ['gbrain', 'sources', 'refresh', first, '--resume'], consent: [], actor: 'agent', requires_exclusive: false, docs: row.anchor, verify: PLAN_VERIFY,
        why: `Resumes the refresh of source ${first} so it finishes; run it for each listed source, then read the plan again. Abandoning a refresh (--abandon) needs the user.` }
    : { consent: [], actor: 'user', requires_exclusive: false, docs: row.anchor, verify: PLAN_VERIFY, why,
        user_message: 'A worktree refresh with no bound source is unfinished. Can you check it with `gbrain doctor --json`? The engine swap waits until it is settled; nothing changed.' };
  return opError('engine_swap_refused', `The swap is refused: ${rows.length} worktree refresh row(s) are unfinished (${list}).`,
    'Finish each refresh (fix), then read the swap plan again. Nothing changed; the brain stays on its current engine.',
    { reason: 'refresh_unsettled', why, docs: row.anchor, fix, detail: `refreshes: ${list}. Next: ${rows.map(r => `${r.id}: ${r.next ?? `gbrain sources refresh ${r.source_ids[0] ?? '<source>'} --resume`}`).join('; ')}. ${row.authority}` });
}

/** Why a managed brain is refused (managedStorageError). */
export type ManagedStorageRefusal = 'unserved' | 'switch_off' | 'not_approved' | 'not_carried';
/** Where the refusal came from: the plan (before any write), the run before its recovery checkpoint (`run_start`), the run
 * after the checkpoint and before the write fence (`run`), or a resumed run with the write fence already up (`fenced`). */
export type ManagedRefusalStage = 'plan' | 'run_start' | 'run' | 'fenced' | 'failback';

const ENGINE_STATUS_VERIFY = { argv: ['gbrain', 'engine', 'status', '--json'] };
/** The way out of a fenced run of a managed brain on a build whose swap does not carry managed mode. */
const FENCED_WAY_OUT = 'A swap run of this brain stopped with the write fence up, so the brain refuses writes until the run finishes. This build cannot finish it without losing managed mode, and the fence also refuses the write that would turn managed storage off. Resume it (gbrain engine swap --to rust --resume) on a build whose swap copies the managed-mode tables to the Rust engine; until then the brain keeps its current engine and its recovery checkpoint. Or give the run up with gbrain engine swap --to rust --abort, which drops the write fence and leaves the brain on its current engine; a later swap starts again from a new plan. Do you want to wait for that build, give the run up, or report the stopped run (gbrain engine swap --status --json) so someone can help sooner?';
/** How a recorded run whose approval read the brain as unmanaged (or an older record that says nothing) continues: the user
 * reads the managed plan and approves its hash on the resume (src/commands/engine-swap.ts). */
const REAPPROVE_WAY = 'To move it as a managed brain, read the managed plan and its known losses (gbrain engine swap --to rust --plan), then approve that plan for this run with gbrain engine swap --to rust --resume --expect <plan hash>.';
/** Why turning managed storage off is not a way out: the swap does not carry persistence_* or op_checkpoints
 * (rust/docs/store/seed.md), where a page held for deletion review keeps its hold. */
const NO_UNMANAGED_SWAP = 'Do not turn managed storage off to swap it: the swap does not carry the deletion review holds managed storage keeps, so retention could then delete a page that waits for review.';
const MANAGED_TABLES_LEFT = 'without the managed carry, the managed-mode tables (persistence_brain, persistence_host_bindings and the rest) are not copied to the Rust store, so the brain would come up unmanaged and its writer coordinator would be off';
const SWITCH_SOURCE_TEXT: Record<'env' | 'config' | 'default', string> = {
  env: 'GBRAIN_SWAP_MANAGED is set and is not on (an empty value reads as off)',
  config: 'GBRAIN_SWAP_MANAGED is not set, and the stored config engine.swap.managed is not on',
  default: 'neither GBRAIN_SWAP_MANAGED nor config engine.swap.managed is set',
};

/**
 * Why the swap reads the brain as managed: the mode row is on, or it is off and a writer binding claims a source's current
 * incarnation. The swap does not copy `persistence_source_bindings` either, so a claimed source would lose its claim and
 * classic sync, which refuses a claimed source (persistence/sync-authority.ts), would run on it after the cutover.
 */
function managedReason(enabled: boolean, claimed: readonly string[], approved = false): string {
  if (enabled) return 'persistence_brain.enabled is true';
  if (approved && claimed.length === 0) return 'the run was approved as a managed brain; persistence_brain.enabled is false now and no writer claims a source, but the run still carries the managed-mode tables, so it is checked as managed';
  return `persistence_brain.enabled is false, but a writer claims source(s) ${claimed.join(', ')} through persistence_source_bindings; the swap does not copy the claim, so classic sync, which refuses a claimed source, would run on it after the cutover`;
}

/**
 * `engine_swap_refused` / `managed_storage`: the plan checks it before any readiness criterion, next to the refresh gate, and
 * the run checks it again before the recovery checkpoint, before the drain and inside the fence transaction (plan.ts
 * managedRunGate). `unserved`: the Rust
 * engine of this build does not serve managed mode (plan.ts rustHoldsManagedStorage). `switch_off`: it does, but the
 * managed-swap switch is off (plan.ts managedSwapSwitch). `not_carried`: the switch is on, but the Rust store's managed carry plan does
 * not carry the managed-mode tables (managed-carry.ts planCarriesManagedMode), so a cutover would leave the brain unmanaged.
 */
export function managedStorageError(kind: ManagedStorageRefusal = 'unserved', opts: { source?: 'env' | 'config' | 'default'; stage?: ManagedRefusalStage; enabled?: boolean; claimed?: readonly string[]; approved?: boolean } = {}): OperationError {
  const row = SWAP_RECOVERY.managed_storage;
  const reason = managedReason(opts.enabled ?? true, opts.claimed ?? [], opts.approved === true);
  const uses = `This brain uses managed storage (${reason}).`;
  const run = opts.stage === 'run' || opts.stage === 'run_start';
  const fenced = opts.stage === 'fenced';
  const changed = fenced
    ? 'The run stopped with the write fence up: the recovery checkpoint and the fence are kept, nothing more was copied, authority was not switched, and the brain keeps its current engine but refuses writes until the run finishes.'
    : opts.stage === 'run_start'
      ? 'The run stopped before the write fence and before the recovery checkpoint: no checkpoint was written, nothing was copied or switched, and the brain keeps its current engine.'
      : run
        ? 'The run stopped before the write fence: the recovery checkpoint is kept, nothing was copied or switched, and the brain keeps its current engine.'
        : 'The swap refuses now, before anything is read or written.';
  const nothing = fenced ? 'Nothing more was copied or switched; the write fence stays up.' : run ? 'Nothing was copied or switched.' : 'Nothing changed.';
  const ask = fenced
    ? 'Ask the user how to finish the fenced run (fix); nothing more was copied or switched.'
    : `Ask the user whether this brain should stay on its current engine (fix); ${run ? 'nothing was copied or switched' : 'nothing changed'}.`;
  // `lead` says why; `question` is the choice for a run with no fence up. A fenced run has one way out (FENCED_WAY_OUT).
  const out = (message: string, why: string, lead: string, question: string, detail: string = row.authority): OperationError => opError('engine_swap_refused', message, ask,
    { reason: 'managed_storage', why, docs: row.anchor, detail,
      fix: { ask_user: true, consent: [], actor: 'user', requires_exclusive: fenced, docs: row.anchor, verify: fenced ? ENGINE_STATUS_VERIFY : PLAN_VERIFY, why,
        user_message: `${lead} ${fenced ? (kind === 'not_approved' ? REAPPROVE_WAY : FENCED_WAY_OUT) : question} ${nothing}` } });
  if (kind === 'switch_off' && opts.stage === 'failback') {
    const source = SWITCH_SOURCE_TEXT[opts.source ?? 'default'];
    return out('Failback is refused: this brain uses managed storage, and the managed-swap switch is off, so failback does not copy the managed-mode tables back to the old engine.',
      `${uses} The managed-swap switch is off (${source}), so failback does not copy the managed-mode tables the Rust engine changed since the swap back to the old engine. Nothing was read from the Rust store or written to the old engine. The Rust engine keeps authority.`,
      'This brain uses managed storage, and the managed-swap switch is off, so failback is refused and the Rust engine keeps authority. The switch (GBRAIN_SWAP_MANAGED=1, or config engine.swap.managed; the variable wins when set) is off by default; with it on, failback copies the managed-mode tables back with the page content.',
      'Do you want to turn the managed-swap switch on and run failback again, or keep this brain on the Rust engine?',
      `${row.authority} Switch: ${source}; gbrain config get engine.swap.managed shows only the stored value.`);
  }
  if (kind === 'switch_off') {
    const source = SWITCH_SOURCE_TEXT[opts.source ?? 'default'];
    return out('The swap is refused: this brain uses managed storage, and the managed-swap switch is off, so the swap does not carry managed mode to the Rust engine.',
      `${uses} The managed-swap switch is off (${source}), so the swap does not carry managed mode to the Rust engine: ${MANAGED_TABLES_LEFT}. ${changed}`,
      `This brain uses managed storage, and the managed-swap switch is off, so the engine swap does not carry managed mode to the Rust engine; the swap is refused and the brain keeps its current engine. The managed-swap switch (GBRAIN_SWAP_MANAGED=1, or config engine.swap.managed; the variable wins when set) is off by default; with it on, the swap carries the managed-mode tables to the Rust store.`,
      'Do you want to keep this brain on its current engine?',
      `${row.authority} Switch: ${source}; gbrain config get engine.swap.managed shows only the stored value.`);
  }
  if (kind === 'not_approved') {
    return out('The swap is refused: this brain started to use managed storage after the swap plan was approved.',
      `The approved plan read this brain as unmanaged, so its hash covers no managed-mode loss, and the brain uses managed storage now (${reason}). The run never moves a managed brain on an unmanaged approval, even with the managed-swap switch on. ${changed}`,
      'This brain started to use managed storage after you approved the engine swap plan, so the run is refused: the plan you approved did not show what a managed brain loses on the Rust engine.',
      `Do you want to keep this brain on its current engine? ${REAPPROVE_WAY}`);
  }
  if (kind === 'not_carried') {
    return out('The swap is refused: this brain uses managed storage, and this build\'s swap does not copy the managed-mode tables to the Rust engine.',
      `${uses} The managed-swap switch is on, but the Rust store's managed carry plan does not carry the managed-mode tables: ${MANAGED_TABLES_LEFT}. A cutover would report success with managed mode lost. ${changed}`,
      `This brain uses managed storage. The managed-swap switch is on, but this build's engine swap does not copy the managed-mode tables to the Rust engine, so the swap is refused and the brain keeps its current engine.`,
      'Do you want to keep this brain on its current engine until a build carries managed mode?');
  }
  return out('The swap is refused: this brain uses managed storage, which this build of the Rust engine does not support.',
    `${uses} The Rust engine of this build does not serve managed mode, so the cutover could not carry it and would fail after writes are fenced. ${changed}`,
    `This brain uses managed storage, and the Rust engine of this build cannot hold a managed brain, so the engine swap is refused.`,
    'Do you want to keep this brain on its current engine?');
}

/** The write fence as a resume reads it (fence.ts primaryFenceState); a fence that cannot be read counts as up. */
export interface ResumeFence { state: 'up' | 'partial' | 'down'; fenced?: number; tables?: number }

/** One sentence on where a recorded run stopped and what the fence does to writes now. */
function fenceWhere(state: string, fence: ResumeFence): string {
  if (fence.state === 'up') return `The run stopped at ${state} with the write fence up, so this brain refuses writes until the run finishes.`;
  if (fence.state === 'partial') {
    return `The run stopped at ${state} with the write fence up on ${fence.fenced ?? 'some'} of ${fence.tables ?? 'its'} tables, so writes to those tables are refused until the run finishes.`;
  }
  return `The run stopped at ${state} and the write fence is not up, so this brain keeps its current engine and takes writes.`;
}

/**
 * `engine_swap_refused` / `managed_storage` for `--resume`: the managed-storage check refuses, and a run of this brain is
 * recorded. It names the run's state and the write fence as read from the primary (`fence`, fence.ts primaryFenceState),
 * never inferred from the recorded state: the fence commits before the record advances. A fence on only some tables still
 * refuses writes to them, so it is never reported as a brain that takes writes. A stopped run is never reported as
 * "nothing changed". The fix asks the user and runs nothing: a plain --resume repeats this refusal.
 */
export function managedResumeError(cause: OperationError, run: { run_id: string; state: string; plan_hash: string }, fence: ResumeFence): OperationError {
  const row = SWAP_RECOVERY.managed_storage;
  const up = fence.state !== 'down';
  const where = fenceWhere(run.state, fence);
  const why = `A swap run of this brain is recorded (run ${run.run_id}, plan ${run.plan_hash}). ${where} --resume checks managed storage again and it refused: ${cause.message}`;
  const ways = up
    ? FENCED_WAY_OUT
    : `You can leave it: the brain keeps its current engine. It moves to Rust only on a build whose swap copies the managed-mode tables to the Rust engine: resume it there (gbrain engine swap --to rust --resume). ${NO_UNMANAGED_SWAP} Which do you want?`;
  return opError('engine_swap_refused', `The resume is refused: this brain uses managed storage. ${where}`,
    'Ask the user (fix) how to finish the recorded run, or whether to keep the brain on its current engine.',
    { reason: 'managed_storage', why, docs: row.anchor, detail: row.authority,
      fix: { ask_user: true, consent: [], actor: 'user', requires_exclusive: up, docs: row.anchor, verify: ENGINE_STATUS_VERIFY, why,
        user_message: `${where} ${ways}` } });
}

/**
 * `engine_swap_refused` / `managed_storage` for a `--resume` of a run whose approval did not read the brain as managed (the
 * record's `managed` is false, or missing on a record an older build wrote) while the brain is managed now. The run never
 * moves a managed brain on that approval, so the user approves the managed plan for this run: `--resume --expect <hash>`
 * with the current plan's hash records `managed` and continues. Every other managed check still runs. Only a record with a
 * losses digest (`managed_approval`) can say the losses changed; a managed record an earlier build wrote has none, and its
 * plan hash also binds readiness, routes and policy, so it says only that the plan hash changed.
 */
export function managedReapprovalError(run: { run_id: string; state: string; plan_hash: string; managed?: boolean; managed_approval?: { plan_hash: string } }, planHash: string, fence: ResumeFence): OperationError {
  const row = SWAP_RECOVERY.managed_storage;
  const where = fenceWhere(run.state, fence);
  const approved = run.managed === true ? (run.managed_approval?.plan_hash ?? run.plan_hash) : null;
  const digested = run.managed_approval !== undefined;
  const recorded = `A swap run of this brain is recorded (run ${run.run_id}, plan ${run.plan_hash}). ${where}`;
  const why = !approved
    ? `${recorded} Its approval did not read this brain as managed, and the brain uses managed storage now; the current plan is ${planHash} and names what a managed brain loses on the Rust engine.`
    : digested
      ? `${recorded} It was approved for the managed plan ${approved}, and what a managed brain loses on the Rust engine has changed since; the current plan is ${planHash}.`
      : `${recorded} It was approved for the managed plan ${approved}, and the plan hash changed since; the record, written by an earlier build, does not say which managed losses were approved. The current plan is ${planHash}.`;
  const said = !approved ? 'The run was approved before this brain used managed storage.'
    : digested ? 'The run was approved for an earlier managed plan, and the managed losses have changed.'
      : 'The run was approved for an earlier managed plan and the plan hash changed; the record does not say which managed losses were approved.';
  return opError('engine_swap_refused', approved
    ? `The resume is refused: the recorded run was approved for another managed plan. ${where}`
    : `The resume is refused: this brain uses managed storage, and the recorded run was not approved for a managed brain. ${where}`,
    'Ask the user (fix) whether to approve the managed plan for this run.',
    { reason: 'managed_storage', why, docs: row.anchor, detail: row.authority,
      fix: { ask_user: true, argv: ['gbrain', 'engine', 'swap', '--to', 'rust', '--resume', '--expect', planHash, '--json'], consent: [], actor: 'user',
        requires_exclusive: true, docs: row.anchor, verify: ENGINE_STATUS_VERIFY, why,
        user_message: `${where} ${said} Read the managed plan and its known losses (gbrain engine swap --to rust --plan), then approve plan ${planHash} for this run?` } });
}

/** `invalid_params` for `--resume` of a run that already succeeded: nothing is left to resume, and a resume never reports
 * success for an engine the config no longer names (a failback moves it back). */
export function nothingToResumeError(run: { run_id: string }): OperationError {
  return opError('invalid_params', `The recorded swap run ${run.run_id} already succeeded; there is nothing to resume.`,
    'Read the plan, then start a new swap with gbrain engine swap --to rust --yes --expect <plan hash>.',
    { docs: 'docs/guides/engine-swap.md#resume',
      fix: { argv: ['gbrain', 'engine', 'swap', '--to', 'rust', '--plan', '--json'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Reads the current plan and its hash for a new swap.' } });
}

/** `engine_swap_refused` / `team_brain` for a mounted brain: the preview swaps the host's personal brain only. */
export function mountedBrainError(brainId: string): OperationError {
  const row = SWAP_RECOVERY.team_brain;
  const why = `The selected brain is the mounted brain ${brainId}, not this machine's own brain. The preview swaps a personal brain only, and a mount is never opened in its place.`;
  return opError('engine_swap_refused', `The swap is refused: ${brainId} is a mounted brain; only the host brain can be previewed.`,
    'Ask the user whether they meant their own brain (fix); nothing changed.',
    { reason: 'team_brain', why, docs: row.anchor, detail: row.authority,
      fix: { ask_user: true, argv: ['gbrain', '--brain', 'host', 'engine', 'swap', '--to', 'rust', '--plan', '--json'], consent: [], actor: 'user', requires_exclusive: false, docs: row.anchor, verify: PLAN_VERIFY, why,
        user_message: `${brainId} is a mounted brain, and the Rust engine preview moves only your own brain. Do you want the plan for your own brain instead? Nothing changed.` } });
}

/** A typed `engine_swap_refused` for `reason`, from its recovery row. `detail` names what was measured (never a value). */
export function swapRefusal(reason: SwapRefusalReason, message: string, why: string, fix?: Action): OperationError {
  const row = SWAP_RECOVERY[reason];
  return opError('engine_swap_refused', `The swap is refused: ${message}`, row.retry, {
    reason, why, docs: row.anchor, detail: row.authority,
    fix: fix ?? { consent: [], actor: row.next === 'ask_user' || row.next === 'tell_user_to_run' ? 'user' : 'agent', requires_exclusive: false, docs: row.anchor, verify: PLAN_VERIFY, why: row.blocker,
      ...(row.next === 'ask_user' || row.next === 'tell_user_to_run' ? { user_message: `${message} Nothing changed; the brain stays on its current engine.` } : {}) },
  });
}

/** `engine_swap_refused` / `evidence_epoch_changed`: the shadow status is read again after the last storage-mode check,
 * and a different epoch id means the evidence the plan read is superseded, so the plan refuses instead of judging it. */
export function evidenceEpochChangedError(before: string | null, after: string | null): OperationError {
  const row = SWAP_RECOVERY.evidence_epoch_changed;
  const why = `The shadow evidence epoch changed while the plan was read (${before ?? 'none'} before the last storage-mode check, ${after ?? 'none'} after it). A plan judged on the earlier epoch could report READY on evidence that no longer counts, so it refuses instead.`;
  return opError('engine_swap_refused', 'The swap plan is refused: a new shadow evidence epoch opened while the plan was read.',
    'Read the swap plan again (fix); nothing changed.',
    { reason: 'evidence_epoch_changed', why, docs: row.anchor, detail: `epoch before: ${before ?? 'none'}; epoch after: ${after ?? 'none'}. ${row.authority}`,
      fix: { argv: planArgv(), consent: [], actor: 'agent', requires_exclusive: false, docs: row.anchor, verify: PLAN_VERIFY, why: 'Reads the plan again against the current evidence epoch; nothing is written.' } });
}
