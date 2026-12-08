/**
 * The shadow follower, child side (shadow follow, plan PR 1). The serving process sends `apply` lines (rows to store),
 * `watermark` and `depth` lines, and `rpc` lines (reconcile's calls into the Rust store); this applies them in order,
 * one at a time, and keeps `follower.json`: applied rows, apply lag histograms, queue depth, the coverage watermark,
 * fingerprint totals and the probe and allocator results. Every number is an EPOCH total (one epoch is one seed).
 *
 * Coverage watermark. Valid means: every committed primary write up to `through` is in the store, or a reconcile
 * pass has proven it. Batches are applied in the order they were called, but their commit times can be out of that
 * order, so an apply moves `through` only up to the latest commit time applied, kept below the earliest batch still
 * queued, and never back. The first reason it went invalid is kept. The child holds the obligations behind an invalid
 * watermark: `fullAt` (something that only a full pass can prove: the time of the last such invalidation) and `dirty`
 * (relations a pass for just those relations repairs, with the time each was last marked). A restore names the time
 * its pass started: it settles an obligation only when that is older than the pass, and the watermark is valid again
 * only when no obligation is left. Every owner session starts with a full obligation, so a restart is never trusted
 * on its own word.
 *
 * Sealing. A serving process that closes cleanly (everything it committed was handed over and applied, nothing lost)
 * sends a `seal` line last; the child then writes `seal` into follower.json: its obligations, the watermark, the size of
 * the invalidation file and its `continuity`. The next owner session takes those obligations over, provided nothing
 * else wrote the file since (`seal.at` is `updated_at`), state.json was not restarted, the evidence epoch is the same
 * and no other process left an invalidation line. It still holds a full obligation of its own (`provisionalAt`) until
 * its serving process confirms that the primary saw no other writer since the seal (seal.ts `confirmSeal`), or a full
 * pass that started after it settles it. A seal is consumed when an owner session starts, whether or not it is taken.
 *
 * Only one child owns the Rust store. A child that does not (another process's) cannot apply anything, so it appends
 * a line to `follower-invalidations.jsonl` for every write it was handed; the owner reads those lines before it
 * advances the watermark and treats each as a full obligation that lasts a second past the line (FOREIGN_LEASE_MS),
 * which covers the writes whose lines were throttled.
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, openSync, readSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RustStore } from '../core/rust-engine/store.ts';
import { heldConfigBuilder, sameHeldConfig, type HeldConfig } from './config-held.ts';
import { countFingerprintMismatches, PROBE_CORPUS, probeRecord, type FingerprintPair, type ProbeMeta } from './fingerprints.ts';
import { CONFIG_DIFFERS, CONFIG_UNREADABLE, lagBucket, NOT_RUN_PROBE, PGLITE_NO_DB_CONTINUITY, readFollowerFile, writeFollowerFile, type FollowerFile, type FollowerSeal, type SealOutcome, type Watermark } from './follow-status.ts';
import { readSeedRecord } from './seed.ts';
import { readShadowState } from './state.ts';

/** The store calls the follower makes; RustStore has them all. */
// `brain` answers the seal's settings check (`configHeld`); a store without it refuses that check, never the follow.
export type FollowStore = Pick<RustStore, 'replaceRelationRows' | 'replaceInterval' | 'relationDigest' | 'relationEntries' | 'allocatorCheck' | 'allocatorAdvance' | 'factFingerprints' | 'seedPlan' | 'holdOwnerOnly'>
  // The engine swap's store fence (docs/guides/engine-swap.md#write-fence); a store without it refuses the call.
  & Partial<Pick<RustStore, 'swapFence' | 'brain'>>
  // The engine swap's managed carry (rust/docs/store/persistence.md, "Managed carry"); a store without it refuses the call.
  & Partial<Pick<RustStore, 'managedCarryPlan' | 'carryManagedRows' | 'carryManagedDelete' | 'carryManagedClear' | 'carryManagedEntries' | 'carryManagedDigest' | 'carryManagedFinish'>>;

/** A managed-carry member of the store, or a refusal naming it when the addon build has none. */
function carryMember<K extends keyof Required<FollowStore> & `carryManaged${string}` | 'managedCarryPlan'>(store: FollowStore, name: K): NonNullable<FollowStore[K]> {
  const member = store[name];
  if (typeof member !== 'function') throw Object.assign(new Error(`this Rust store has no ${name}: install the addon built with this gbrain`), { code: 'carry_member_missing' });
  return member.bind(store) as NonNullable<FollowStore[K]>;
}

export const FOLLOW_CHILD_QUEUE_BOUND = 1024;
const WRITE_EVERY_MS = 1_000;
/** The watermark reason while a confirmed seal waits for its commit (seal.ts reads the primary a second time first). */
export const SEAL_CONFIRM_PENDING = 'seal_confirm_pending';
/** A commit for another mark, or with no confirmation waiting: the seal is dropped. */
export const SEAL_COMMIT_MISMATCH = 'seal_commit_mismatch';
/** The store's settings moved after the serving process's last check read and before its commit: the seal is dropped. */
export const SEAL_CONFIG_CHANGED = 'config_changed';
const FOREIGN_FILE = 'follower-invalidations.jsonl';
const FOREIGN_LEASE_MS = 1_000;

/**
 * The relations whose rows hang off a row of each relation, one level down: the store's `DEPENDENTS`
 * (rust/crates/gbrain-store/src/seed/follow.rs; test/shadow-follow-units.test.ts pins the copy). A displaced row keeps
 * them, and on the primary they went with the row unless it was renamed, so each is rechecked after a displacement.
 */
const DISPLACED_DEPENDENTS: Readonly<Record<string, readonly string[]>> = {
  pages: ['tags', 'content_chunks', 'links', 'timeline_entries', 'page_versions', 'raw_data', 'wanted_links', 'takes', 'synthesis_evidence',
    'page_facts_reconcile', 'chronicle_page_state', 'entity_identities', 'link_relationships', 'link_transitions', 'guest_marks', 'guest_promotions'],
  content_chunks: ['code_edges_chunk', 'code_edges_symbol'],
  takes: ['synthesis_evidence'],
  derived_generations: ['derived_generation_items'],
};

/**
 * The relations the store copies whose column points at a row of each relation with `ON DELETE SET NULL` (src/schema.sql; test/shadow-follow-units.test.ts pins
 * it). The store keeps them as they were, and the primary cleared that column when the row went, so each is rechecked after a displacement too.
 */
const DISPLACED_SET_NULL: Readonly<Record<string, readonly string[]>> = { pages: ['files'] };

/** The `deferred` key of a displacement's one lag sample: the displaced relation follows it. */
const DISPLACED_MARK = 'displaced:';

/** `relation` and every relation below it in DISPLACED_DEPENDENTS, then DISPLACED_SET_NULL, each once. */
export function displacedClosure(relation: string): string[] {
  const out = [relation];
  for (let i = 0; i < out.length; i++) for (const dep of [...(DISPLACED_DEPENDENTS[out[i]!] ?? []), ...(DISPLACED_SET_NULL[out[i]!] ?? [])]) if (!out.includes(dep)) out.push(dep);
  return out;
}

/**
 * A serving process lost a write on its way to its child (the child is gone, refused the line, or the process closed):
 * leave a line for the owner, as a non-owner child does, so the owner and the next session's seal check see it.
 */
export function noteLostWrite(dir: string, reason: string, at: number = Date.now()): boolean {
  try { appendFileSync(join(dir, FOREIGN_FILE), `${JSON.stringify({ at, pid: process.pid, reason })}\n`); return true; } catch { return false; /* the caller keeps the loss and retries (lostWriteRecorder) */ }
}

/** The serving process's record of writes its child will never hear of (attach.ts `onLost`). */
export interface LostWriteRecorder {
  /** A write was lost: leave a line for the owner (one a second is enough: the owner reads any line as "a write was lost"). */
  note(reason: string): void;
  /** Before a seal: tries a loss not yet recorded again; false when it is still unrecorded (the close must not seal). */
  flush(): boolean;
  /** The loss still waiting to be recorded, or null. */
  pending(): string | null;
  stop(): void;
}

export const LOST_WRITE_UNRECORDED = 'lost_write_unrecorded';

/**
 * Only a line that was written starts the one-second throttle. A line that failed is kept as an obligation: retried on
 * an unref timer (and by the next loss, throttle or not), told at once to a live child (`invalidate`, which revokes a
 * seal it holds: follow-child.ts `revokeSeal`), and a close that cannot record it refuses to seal. A process that exits
 * while the storage still fails loses it (the residual a full pass covers).
 */
export function lostWriteRecorder(o: { dir: string; now?: () => number; retryMs?: number; invalidate?: (reason: string) => void }): LostWriteRecorder {
  const now = o.now ?? Date.now;
  let lostAt = 0;
  let pending: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const attempt = (reason: string): boolean => {
    const at = now();
    if (noteLostWrite(o.dir, reason, at)) { lostAt = at; pending = null; return true; }
    pending = reason;
    return false;
  };
  const retry = (): void => {
    if (timer || pending === null) return;
    timer = setTimeout(() => { timer = null; if (pending !== null && !attempt(pending)) retry(); }, o.retryMs ?? 1_000);
    (timer as { unref?: () => void }).unref?.();
  };
  return {
    note(reason) {
      if (pending === null && now() - lostAt < 1_000) return;
      if (attempt(reason)) return;
      try { o.invalidate?.(LOST_WRITE_UNRECORDED); } catch { /* no live child: the close refuses to seal */ }
      retry();
    },
    flush: () => pending === null || attempt(pending),
    pending: () => pending,
    stop() { if (timer) { clearTimeout(timer); timer = null; } },
  };
}

/**
 * The settings the store holds, as digests (config-held.ts): the seal compares them with the database's. Listed by key,
 * never through the store's object form (`getAllConfig`), which drops a key named `__proto__`. The listing and the
 * read are two store reads: the keys are listed again after the read, and a list that moved in between (a store
 * transaction that added or deleted a key) refuses as `config_unreadable`, so the digest is never of a map the store
 * did not hold. Each read is one store snapshot. A read the store rejects (a corrupt or unreadable settings record)
 * refuses as `config_unreadable` too, so the close invalidates the watermark rather than keep it as for `read_failed`;
 * the original error goes to `report` first, so a Rust panic there is still recorded.
 */
async function configHeld(store: FollowStore, report: (error: unknown) => void): Promise<HeldConfig> {
  const unreadable = (): Error => Object.assign(new Error('the store cannot list its settings'), { code: 'config_unreadable' });
  const brain = store.brain;
  if (typeof brain?.listConfigKeys !== 'function' || typeof brain.getConfigValues !== 'function') throw unreadable();
  const read = async (call: () => Promise<unknown>): Promise<unknown> => { try { return await call(); } catch (error) { report(error); throw unreadable(); } };
  const keys: unknown = await read(() => brain.listConfigKeys(''));
  const rows: unknown = Array.isArray(keys) ? await read(() => brain.getConfigValues(keys)) : null;
  if (!Array.isArray(rows)) throw unreadable();
  const again: unknown = await read(() => brain.listConfigKeys(''));
  const same = Array.isArray(again) && again.length === (keys as unknown[]).length && again.every((key, i) => key === (keys as unknown[])[i]);
  if (!same || rows.length !== again.length) throw Object.assign(new Error('the store settings changed while they were read'), { code: 'config_unreadable' });
  const held = heldConfigBuilder();
  for (const row of rows as Array<{ key: string; value: string }>) held.add(row.key, row.value);
  return held.done();
}

/** Size of the invalidation file: 0 when there is none, null when it cannot be read. */
function foreignSize(dir: string): number | null {
  try { return statSync(join(dir, FOREIGN_FILE)).size; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : null; }
}

interface ApplyEvent {
  t: 'apply'; seq: number; committed_at: number; relation: string; generation: number; queued?: number;
  /** The earliest commit time the serving process still holds (follower.ts `heldFrom`); absent or null for none. */
  held_from?: number | null;
  keys: Parameters<RustStore['replaceRelationRows']>[3]; rows: Record<string, string | null>[];
  digests: Parameters<RustStore['replaceRelationRows']>[5]; fp?: (FingerprintPair | null)[];
  /** The primary's owner-only held flag was set when the serving process read these rows. */
  held?: boolean;
  /** `false`: maintenance the follower sent on its own (`follower.ts` `closeMarks`), not a followed write, so it adds no lag sample. */
  sample?: false;
}
export type FollowEvent = ApplyEvent
  | { t: 'watermark'; valid: false; reason: string; relation?: string; committed_at?: number }
  | { t: 'depth'; queued: number; held_from?: number | null }
  | { t: 'rpc'; id: number; method: string; args: Record<string, unknown> }
  | { t: 'seal'; db_at: string | null; refused?: string };

export interface FollowChildOptions {
  dir: string;
  /** The Rust store, or null when the addon is unavailable. */
  store: () => Promise<FollowStore | null>;
  /** The child owns the Rust store (a second process's child is an ipc client and writes nothing). */
  owner: () => boolean;
  writeControl: (line: string) => void;
  now?: () => number;
  /** Called with the boundary (`apply`, `fingerprint`, `reconcile`) and the error whenever a Rust call in the follower throws. */
  onRustError?: (boundary: string, error: unknown) => void;
  /**
   * The evidence epoch the readiness inputs below are counted under (evidence-epoch.ts), or null when this child has none.
   * Left out, nothing is tagged (the follower knows no epochs). The store calls keep using the seed id.
   */
  epochId?: () => string | null;
}

/** Fingerprint counters as follower.json must hold them: whole, non-negative numbers (`relation_level_fact_writes` may be absent). */
function validFingerprints(v: unknown): boolean {
  if (typeof v !== 'object' || v === null) return false;
  const f = v as Record<string, unknown>;
  const count = (n: unknown): boolean => Number.isSafeInteger(n) && (n as number) >= 0;
  return count(f.checked_rows) && count(f.mismatches) && (f.relation_level_fact_writes === undefined || count(f.relation_level_fact_writes));
}

/**
 * Whether follower.json holds evidence that keeps criterion 7 from passing: a fingerprint mismatch, a failed probe or a
 * failed allocator check. Every write of such a file is flushed, so no later write leaves it to a power loss.
 */
function holdsVeto(file: FollowerFile): boolean {
  return file.fingerprints.mismatches > 0 || file.probe?.state === 'fail' || (file.allocators?.verified === false && file.allocators.checked_at !== null);
}

/** A short code for a failure: the error's `code`, else its class name, and only when it is a plain token (never text that could hold content). */
const errorCode = (error: unknown): string => {
  const raw = (error as { code?: unknown } | null)?.code ?? (error instanceof Error ? error.name : 'rpc_failed');
  return typeof raw === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(raw) ? raw : 'rpc_failed';
};

/** The relations of the managed carry (`managedCarryPlan`): the only relation names a carry refusal may repeat. */
const CARRY_RELATIONS = new Set([
  'git_canonical_brain', 'op_checkpoint_paths', 'op_checkpoints', 'persistence_brain', 'persistence_consumers', 'persistence_counters', 'persistence_effects',
  'persistence_host_bindings', 'persistence_local_writers', 'persistence_requests', 'persistence_source_bindings', 'persistence_topology_changes',
  'persistence_worktree_refreshes', 'persistence_worktrees', 'persistence_writer_protocols', 'sync_wanted_markers',
]);
/**
 * What a managed-carry refusal says beyond its code, from the store's message prefix: `carry_<reason>: <relation>: ...`
 * (`carry_entry_mismatch`, `carry_native_mismatch`, `carry_sealed`, `carry_consumer_live`, `carry_json_inexact`) or
 * `carry <relation>.<column>: ...`. Only the reason token, a relation of the plan and a column identifier come through, never the rest.
 */
const carryDetail = (error: unknown): { reason?: string; relation?: string; column?: string } => {
  const message = error instanceof Error ? error.message : '';
  // `carry_json_inexact: <relation>.<column>:` names the column too; the column of a refusal about a relation the plan does not hold is not repeated.
  const reason = /^(carry_[a-z_]{1,40}):(?: ([a-z_]{1,48})(?:\.([a-z_]{1,48})(?=:)|[:.]))?/.exec(message);
  if (reason) {
    const named = reason[2] && CARRY_RELATIONS.has(reason[2]);
    return { reason: reason[1], ...(named ? { relation: reason[2] } : {}), ...(named && reason[3] ? { column: reason[3] } : {}) };
  }
  // `carry <relation>.<column>: ...`, and `carry <relation>: unknown column <column>` / `missing column <column>` for a row's columns.
  const column = /^carry ([a-z_]{1,48})(?:\.([a-z_]{1,48}))?:(?: (?:unknown|missing) column ([a-z_]{1,48})\b)?/.exec(message);
  if (!column || !CARRY_RELATIONS.has(column[1])) return {};
  const col = column[2] ?? column[3];
  return { relation: column[1], ...(col ? { column: col } : {}) };
};

/** The `primaryNow` of a finish call: absent, or a string the store parses. Anything else is refused, never read as absent (a finish without it would count every consumer as live and skip the clock check). */
function primaryNowArg(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw Object.assign(new Error('carry finish primaryNow: must be an ISO-8601 string'), { code: 'invalid_argument' });
  return value;
}

/** The `primarySequenceFloor` of a finish call: absent, or a decimal string (a bigint's last value, kept exact). Anything else is refused. */
function sequenceFloorArg(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) throw Object.assign(new Error('carry finish primarySequenceFloor: must be a decimal string'), { code: 'invalid_argument' });
  return value;
}

/** A store that answers a floor it did not honour (an addon older than the argument ignores it) leaves the counter where a deleted request's number can be handed out again: refused, not carried. */
function checkSequenceFloorHonoured(answer: unknown, floor: string | undefined): void {
  const next = (answer as { floors?: { next_sequence?: unknown } } | null)?.floors?.next_sequence;
  if (floor === undefined || typeof next !== 'number' || BigInt(next) > BigInt(floor)) return;
  throw Object.assign(new Error(`carry_floor_ignored: the Rust store's next sequence ${next} is not past the primary's ${floor}; the store build does not take the primary's sequence floor`), { code: 'carry_floor_ignored' });
}

export class FollowChild {
  private readonly file: FollowerFile | null;
  private chain: Promise<void> = Promise.resolve();
  private depth = 0;
  private servingQueued = 0;
  /**
   * The earliest commit time the serving process still holds, as of its latest line (Infinity for none). Taken when the line arrives: anything it sent
   * before is in `waiting` by then, so `waiting` and this together bound every commit not yet applied.
   */
  private servingFrom = Infinity;
  private readonly waiting: number[] = [];
  /** Invalidation lines queued in `chain` and not yet run: a hold release (`servingFrom`) taken at arrival must not carry `through` past the write one marks. */
  private marksQueued = 0;
  /** The latest commit time of a batch this session applied. With `waiting`, it bounds how far the watermark may move (`advanceThrough`). */
  private appliedThrough = -Infinity;
  private lastWrite = 0;
  private fullAt: number | null = null;
  private readonly dirty = new Map<string, number>();
  /** Relation-level marks not yet settled by a pass (by relation, or `displaced:<relation>` for a displacement, settled with its whole closure): the earliest commit time and how many. A pass that settles them adds one lag sample each, measured from that earliest commit (so a deferred write is never faster in the histogram than it was). */
  private readonly deferred = new Map<string, { first: number; n: number }>();
  /** Whether this child owned the store when it last looked: a false-to-true change is a promotion (`owner()`). */
  private wasOwner = false;
  /** A promotion whose invalid coverage is not on disk yet: every write is flushed, and none is throttled, until one lands. */
  private promotionUnflushed = false;
  /** Counts everything that can change what the store holds or whether it is covered; a stable read needs it unmoved (`barrier`, `exclusive`). */
  private changes = 0;
  private foreignOffset = 0;
  private lastForeign = 0;
  private foreignTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly now: () => number;
  /** This owner session's continuity (null for a child that does not own the store). */
  private continuity: string | null = null;
  /** The full obligation of a session that took a seal over, until the seal is confirmed or a full pass after it settles it. */
  private provisionalAt: number | null = null;
  /** The seal this session took over and has not confirmed yet. */
  private pendingSeal: { db_at: string | null; watermark: Watermark } | null = null;
  /**
   * The seal the serving process confirmed after its first read, waiting for `commitSeal` (sent only after its second
   * read was quiet too), with the reason the watermark showed before. Held invalid until then (`seal_confirm_pending`).
   */
  private confirmedPending: { seal: { db_at: string | null; watermark: Watermark }; reason: string | null } | null = null;
  /** The seal this session wrote; dropped by anything that happens after it. */
  private seal: FollowerSeal | null = null;

  constructor(private readonly o: FollowChildOptions) {
    this.now = o.now ?? Date.now;
    const seed = readSeedRecord(o.dir);
    if (seed?.digests !== true) { this.file = null; return; } // no seed, or one written before follow: nothing to follow
    const old = readFollowerFile(o.dir);
    // Counters that are not whole numbers are unreadable evidence: added to, they would be written as null.
    const keep = old && old.seed_id === seed.seed_id && validFingerprints(old.fingerprints) ? old : null;
    const seal = keep?.seal;
    this.file = keep ?? {
      version: 1, epoch_id: seed.seed_id, seed_id: seed.seed_id, epoch_started_at: seed.finished_at, updated_at: new Date(this.now()).toISOString(), applied_rows: 0,
      queue_depth: 0, lag_ms: 0, last_seq: null, watermark: { valid: false, through: null, invalidated_reason: 'not_reconciled' },
      lag: { epoch: [], hours: {} }, fingerprints: { checked_rows: 0, mismatches: 0 }, probe: NOT_RUN_PROBE,
      allocators: { verified: false, checked_at: null },
    };
    delete this.file.seal; // only the owner start below may use it, and never twice
    if (!o.owner()) { delete this.file.continuity; return; }
    this.wasOwner = true;
    // Why no seal is taken over, named in status: a close that would not seal left its own reason.
    const prior = keep?.seal_outcome;
    const refusal = !keep ? 'follower_state_reset' : !seal ? (prior?.outcome === 'not_sealed' && prior.reason ? prior.reason : 'no_seal') : this.takeSeal(keep, seal);
    if (refusal === null) { this.syncEpoch(); this.takePendingLag(); return; }
    this.outcome('refused', refusal);
    this.syncEpoch();
    this.takePendingLag();
    // A new owner session proves nothing about the writes before it: only a full pass that starts after this settles it.
    this.invalidate(keep ? 'follower_session_start' : 'not_reconciled');
    this.continuity = randomUUID();
    this.file.continuity = this.continuity;
    const clear = (): boolean => { try { writeFileSync(join(o.dir, FOREIGN_FILE), ''); return true; } catch { return false; } };
    if (!seal) {
      clear(); // no seal on disk: the old lines name writes this session's own invalidation above already covers
      this.write(true);
      return;
    }
    // The seal is still on disk until this session's first write. A blocker line appended to the existing bytes (never
    // after a truncation, which could bring the file back to the seal's exact foreign size) keeps it untakeable if
    // that write fails or this process dies first. Only once the seal-free file is on disk are the old lines cleared.
    this.appendForeign('seal_revoked');
    // The old lines and its own blocker are not read back as new writes (an unknown size: all of them are).
    this.foreignOffset = foreignSize(o.dir) ?? 0;
    // Shown refused and invalid at once, with the seal removed.
    if (this.write(true) && clear()) this.foreignOffset = 0;
  }

  /**
   * Takes over the obligations a clean close sealed, when nothing could have written behind them: the file was last
   * written by that seal, state.json was not restarted, the evidence epoch is the same and no other process left an
   * invalidation line. The seal is removed from disk first, so it is used at most once. The session still holds a full
   * obligation of its own until `confirmSeal` (the primary saw no other writer since the seal) or a full pass settles it.
   */
  private takeSeal(keep: FollowerFile, seal: FollowerSeal): string | null {
    const file = this.file!;
    if (seal.version !== 1) return 'seal_unreadable';
    if (seal.at !== keep.updated_at) return 'seal_rewritten';
    if (typeof seal.continuity !== 'string' || !seal.continuity) return 'seal_no_continuity';
    // A seal with no database mark is what a PGLite close wrote: nothing proves the database was untouched since.
    if (typeof seal.db_at !== 'string' || !seal.db_at) return PGLITE_NO_DB_CONTINUITY;
    if ((seal.evidence_epoch ?? null) !== (this.o.epochId ? this.o.epochId() : null)) return 'evidence_epoch_changed';
    const state = readShadowState(this.o.dir);
    if (state?.enabled !== true) return 'shadow_disabled';
    if (state.started_at !== seal.state_started_at) return 'shadow_restarted';
    const size = foreignSize(this.o.dir);
    if (size === null) return 'invalidations_unreadable';
    if (size !== seal.foreign_size) return 'invalidation_after_seal';
    // One first write removes the seal AND shows the provisional invalid watermark: a process killed right after it
    // leaves no seal to take twice and no valid watermark the takeover has not confirmed. A failed write changes nothing
    // on disk (never a freshened valid file); the caller then leaves a blocker for the seal it could not remove.
    const at = new Date(this.now()).toISOString();
    const watermark = seal.watermark?.valid === true
      ? { valid: false, through: null, invalidated_reason: 'follower_session_start' }
      : { ...file.watermark, valid: false, through: null };
    const out: FollowerFile = { ...file, updated_at: at, watermark, seal_outcome: { outcome: 'taken', reason: null, at } };
    delete out.seal;
    try { writeFollowerFile(this.o.dir, out, { durable: holdsVeto(out) }); } catch { return 'seal_consume_failed'; }
    Object.assign(file, out);
    this.foreignOffset = size;
    this.continuity = seal.continuity;
    this.fullAt = typeof seal.full_at === 'number' ? seal.full_at : null;
    for (const [relation, at] of Object.entries(seal.dirty ?? {})) if (typeof at === 'number') this.dirty.set(relation, at);
    this.pendingSeal = { db_at: seal.db_at ?? null, watermark: { ...seal.watermark } };
    this.provisionalAt = this.now();
    this.changes++;
    // Shown invalid until confirmed (written above); a seal that was already invalid keeps its own first reason.
    return null;
  }

  /** Records the last seal decision for status (written with the file's next write). */
  private outcome(outcome: SealOutcome['outcome'], reason: string | null): void {
    if (this.file) this.file.seal_outcome = { outcome, reason, at: new Date(this.now()).toISOString() };
  }

  /**
   * The probe, fingerprint totals, allocator verification and lag histograms are readiness evidence of ONE evidence epoch.
   * They are tagged with it (`evidence_epoch`); when the epoch is not the one they were counted under (a rotation, or a
   * file from before the tag) they start over, so the status never reports another build's evidence as this one's.
   */
  private syncEpoch(): void {
    const file = this.file;
    if (!file || !this.o.epochId || !this.owner()) return;
    const id = this.o.epochId();
    if ((file.evidence_epoch ?? null) === id && file.evidence_epoch !== undefined) return;
    file.evidence_epoch = id;
    file.lag = { epoch: [], hours: {} };
    delete file.pending_lag; this.deferred.clear(); // a write of another epoch is that epoch's evidence
    file.fingerprints = { checked_rows: 0, mismatches: 0 };
    file.probe = NOT_RUN_PROBE;
    file.allocators = { verified: false, checked_at: null };
  }

  /** Whether this child owns the Rust store now; a child that becomes the owner first takes in the last owner's lag evidence (`promoted`). */
  private owner(): boolean {
    const owns = this.o.owner();
    if (owns && !this.wasOwner) {
      this.wasOwner = true;
      this.promoted();
      // Until this write lands, follower.json is the last owner's and may still show its coverage valid: it goes out
      // flushed now, before the caller awaits anything (the store's open). A failed write is retried by every later one.
      // It keeps the throttle's last write time, so the write of what caused the promotion (a fact write's count) still goes out.
      this.promotionUnflushed = true;
      const last = this.lastWrite;
      this.write(true, true);
      this.lastWrite = last;
    } else if (!owns) this.wasOwner = false;
    return owns;
  }

  /**
   * A child that started as a client and now owns the store: its copy of follower.json is from its start, so before its
   * first owner write it takes what the last owner wrote since: the waiting lag samples, the lag histograms and the
   * fingerprint evidence (mismatch counts, probe, allocator check), from a file of the same seed and of its own or the
   * current evidence epoch. A missing or unreadable file, or one of another seed or epoch, may have held mismatches:
   * the probe and allocator check start over and coverage is invalid, so criterion 7 cannot pass until a full pass
   * earns them again. Either way the promoted session holds a full obligation, as a new owner session does. Nothing
   * else in the file is reread here.
   */
  private promoted(): void {
    const file = this.file;
    if (!file) return;
    const disk = readFollowerFile(this.o.dir); // null for a missing or unreadable file
    const epoch = disk?.evidence_epoch ?? null;
    const current = this.o.epochId ? this.o.epochId() : (file.evidence_epoch ?? null);
    const isObject = (v: unknown): boolean => typeof v === 'object' && v !== null;
    if (!disk || disk.seed_id !== file.seed_id || (epoch !== (file.evidence_epoch ?? null) && epoch !== current)
      || !validFingerprints(disk.fingerprints) || !isObject(disk.probe) || !isObject(disk.allocators)) {
      file.probe = NOT_RUN_PROBE;
      file.allocators = { verified: false, checked_at: null };
      this.invalidate('promoted_evidence_unreadable');
      return;
    }
    if (epoch !== (file.evidence_epoch ?? null)) file.evidence_epoch = epoch; // the last owner already moved to the current epoch
    file.fingerprints = disk.fingerprints;
    file.probe = disk.probe;
    file.allocators = disk.allocators;
    if (disk.lag && typeof disk.lag === 'object') file.lag = disk.lag;
    this.deferred.clear(); // the file is the record of what is still waiting: a sample this child wrote before may since have been taken
    file.pending_lag = disk.pending_lag;
    this.takePendingLag();
    // Like a new owner session, a promoted one proves nothing about the writes before it (the last owner's relation
    // obligations are not in the file): only a full pass that starts after this settles it.
    this.invalidate('owner_promoted');
  }

  /**
   * Takes over the relation-level writes an earlier owner session of this epoch left waiting for their lag sample, with
   * or without a seal: the first pass that settles each relation samples them from their commit. A malformed entry is
   * dropped; the obligation to repair the relation is the watermark's, not this record's.
   */
  private takePendingLag(): void {
    const pending = this.file?.pending_lag;
    if (!pending || typeof pending !== 'object') return;
    for (const [relation, mark] of Object.entries(pending)) {
      if (!Number.isFinite(mark?.first) || !Number.isInteger(mark?.n) || mark.n <= 0) continue;
      const have = this.deferred.get(relation);
      if (have) { have.first = Math.min(have.first, mark.first); have.n += mark.n; } else this.deferred.set(relation, { first: mark.first, n: mark.n });
    }
  }

  /** Queues one event; ordering is the order of calls. */
  handle(event: FollowEvent): void {
    if (event.t === 'depth') { this.servingQueued = event.queued; this.servingFrom = event.held_from ?? Infinity; return; }
    const apply = event.t === 'apply';
    if (apply && this.depth >= FOLLOW_CHILD_QUEUE_BOUND) { this.invalidate('child_queue_full'); return; }
    if (apply) { this.depth++; this.servingQueued = event.queued ?? 0; this.servingFrom = event.held_from ?? Infinity; this.waiting.push(event.committed_at); }
    // A relation the serving process reports as unverified goes dirty at once, not behind the queue: a fact check that never
    // returns holds every line behind it. It only marks, and `changes` moves, so a read waiting on the queue is dropped.
    if (event.t === 'rpc' && event.method === 'relationDirty') { void this.run(event); return; }
    const mark = event.t === 'watermark';
    if (mark) this.marksQueued++;
    this.chain = this.chain.then(() => this.run(event)).catch(() => { /* run never throws */ }).finally(() => { if (apply) this.depth--; if (mark) this.marksQueued--; });
  }

  /** True while the follower holds committed work, older than `ms`, that it has not applied (evidence for a `stale` comparison). */
  pendingBefore(ms: number): boolean { return this.waiting.some((committed) => committed < ms); }

  /** True while a relation is dirty: the store differs from the primary on it until a pass repairs it (evidence for a `stale` comparison, reason `relation_dirty`). */
  dirtyNow(): boolean { return this.dirty.size > 0; }

  /**
   * The barrier's answer, handed out by the `barrier` call: the child has applied every apply line before it and the
   * coverage watermark is valid. Returns the change count to hold the read to, or throws (`watermark_invalid`).
   */
  private barrier(): number {
    this.readForeign();
    if (!this.file?.watermark.valid) throw Object.assign(new Error('the coverage watermark is not valid'), { code: 'watermark_invalid' });
    return this.changes;
  }

  /**
   * Runs `read` after everything queued before it and before anything queued after it: no apply, reconcile call or
   * invalidation runs in between. Resolves with its value when nothing changed since the barrier's `stamp` and the
   * watermark is still valid before and after the read, else null (the sample stays inconclusive).
   */
  exclusive<T, W = never>(stamp: number, read: () => Promise<T>, wait?: { ms: number; onTimeout: W }): Promise<T | W | null> {
    let abandoned = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = this.chain.then(async () => {
      if (abandoned) return null; // the caller gave up waiting for the lock: the read never runs
      if (timer) clearTimeout(timer);
      const stable = (): boolean => { this.readForeign(); return this.changes === stamp && this.file?.watermark.valid === true; };
      if (!stable()) return null;
      const value = await read();
      return stable() ? value : null;
    });
    this.chain = run.then(() => undefined, () => undefined);
    if (!wait) return run;
    // The wait for the lock has a deadline of its own: an apply that never ends holds the chain, and a caller behind it must not wait for ever.
    return Promise.race([run, new Promise<W>((resolve) => { timer = setTimeout(() => { abandoned = true; resolve(wait.onTimeout); }, Math.max(1, wait.ms)); (timer as { unref?: () => void }).unref?.(); })]);
  }

  /** Settles when everything queued so far has ended: a caller that gave up on the lock tracks it as a stall (child.ts), so a chain that never ends is seen. */
  pending(): Promise<void> { return this.chain; }

  /** Flushes follower.json (called on the heartbeat). */
  tick(): void { this.readForeign(); this.syncEpoch(); this.write(true); }

  /**
   * The last write of this session. The invalidation lines are read first: a veto the serving process appended (seal.ts
   * `revoke`) while no heartbeat or call came after it must not leave a valid file behind when the child exits.
   */
  async close(): Promise<void> {
    await this.chain;
    if (this.foreignTimer) { clearTimeout(this.foreignTimer); this.foreignTimer = null; this.appendForeign('closing'); }
    this.readForeign();
    this.write(true);
  }

  private async run(event: FollowEvent): Promise<void> {
    this.syncEpoch();
    if (event.t === 'seal') { this.sealNow(event.db_at ?? null, event.refused); return; }
    this.revokeSeal(); // anything after a seal (an apply, an invalidation, a reconcile call) voids it, on disk first
    if (event.t === 'apply') await this.apply(event);
    else if (event.t === 'watermark') this.invalidate(event.reason, event.relation, undefined, Number.isFinite(event.committed_at) ? event.committed_at : undefined);
    else if (event.t === 'rpc') await this.rpc(event);
    this.write(false);
  }

  /**
   * The serving process closed cleanly and handed over everything it committed: record the obligations for the next
   * owner session. Nothing is sealed while an invalidation line is unread (or the file cannot be read): that line names
   * a write this session holds no obligation for yet. A session start not yet confirmed is sealed as a full obligation.
   */
  private sealNow(dbAt: string | null, refused?: string): void {
    const file = this.file;
    if (!file || !this.owner() || this.continuity === null) return;
    const notSealed = (reason: string): void => {
      const had = this.seal !== null;
      this.seal = null;
      this.outcome('not_sealed', reason);
      if (!this.write(true) && had) this.appendForeign('seal_revoked'); // an earlier seal is still on disk: make it stale
    };
    // Read before any write here, a refused seal's included: a veto line appended since the last read is taken in.
    this.readForeign();
    if (refused) {
      const reason = typeof refused === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(refused) ? refused : 'refused';
      // Settings that differ are a difference no write names, so no apply or invalidation line will repair it: the
      // watermark goes invalid now, with a full obligation, and readiness (which reads this file while no process
      // serves) shows the follower behind before the next start. Settings the store could not list are treated the
      // same: equality was not shown. Any other refusal names writes the next session's own full pass already owes,
      // and keeps the watermark it had.
      if (reason === CONFIG_DIFFERS || reason === CONFIG_UNREADABLE) this.invalidate(reason);
      notSealed(reason);
      return;
    }
    const size = foreignSize(this.o.dir);
    if (size === null) { notSealed('invalidations_unreadable'); return; }
    if (size !== this.foreignOffset) { notSealed('invalidation_unread'); return; }
    const fullAt = this.provisionalAt === null ? this.fullAt : Math.max(this.fullAt ?? 0, this.provisionalAt);
    this.seal = {
      version: 1, at: '', continuity: this.continuity, foreign_size: size, full_at: fullAt, dirty: Object.fromEntries(this.dirty),
      watermark: { ...file.watermark }, state_started_at: readShadowState(this.o.dir)?.started_at ?? null,
      evidence_epoch: this.o.epochId ? this.o.epochId() : null, db_at: dbAt,
    };
    this.outcome('sealed', null);
    this.write(true);
  }

  /**
   * Removes a seal this session wrote, from disk before anything else happens: a process killed after the next event
   * must not leave a seal that never saw it. When that write fails the seal is still on disk, so a line in the
   * invalidation file makes its foreign size stale (the next owner then refuses it).
   */
  private revokeSeal(): void {
    if (!this.seal) return;
    this.seal = null;
    this.outcome('not_sealed', 'seal_revoked');
    if (!this.write(true)) this.appendForeign('seal_revoked');
  }

  /**
   * `relation` makes only that relation dirty; `until` (default now) is the time a pass must start after to settle it.
   * A relation mark also waits for a lag sample (from `committed`, else now; none when `sample` is false) and, for `facts`,
   * counts a fact write no fingerprint checks: readiness criterion 7 reads no evidence while those are the only fact writes of the epoch.
   * `write: false` is a mark that is no write (the serving process could not read a relation): it dirties the relation
   * and invalidates the watermark, and adds no lag sample and no fact write count, whatever `sample` says.
   */
  private invalidate(reason: string, relation?: string, until = this.now(), committed?: number, sample = true, write = true): void {
    const w = this.file?.watermark;
    if (!w) return;
    this.changes++;
    this.revokeSeal();
    if (!this.owner()) { this.noteForeign(reason); return; }
    if (relation) {
      this.dirty.set(relation, Math.max(this.dirty.get(relation) ?? 0, until));
      if (write && sample) this.defer(relation, Math.min(committed ?? until, until));
      if (write && relation === 'facts') this.file!.fingerprints.relation_level_fact_writes = (this.file!.fingerprints.relation_level_fact_writes ?? 0) + 1;
    } else this.fullAt = Math.max(this.fullAt ?? 0, until);
    // The first reason is kept, except a confirmation waiting for its commit: what invalidated it is the reason then.
    if (!w.valid && w.invalidated_reason !== SEAL_CONFIRM_PENDING) return;
    w.valid = false; w.through = null; w.invalidated_reason = reason;
  }

  /**
   * The store removed rows to make room for a write: the relation differs from the primary until a pass for it repairs it. So do
   * the relations below it: a displaced page takes its tags with it, and keeps its chunks, links, timeline entries and the rest,
   * which the primary removed with the page unless it was renamed (a page deleted and recreated before a recheck).
   * One displacement is one lag sample, not one per relation below it: 17 samples for a displaced page, timed from the
   * displacement, would pull the lag p99 under readiness criterion 1's limit while a slow tail is still there. The sample waits
   * (`displaced:<relation>`) until every relation of the closure is repaired, so it is timed to the last repair.
   */
  private relationDisplaced(relation: string): void {
    for (const dirty of displacedClosure(relation)) {
      this.invalidate('relation_dirty', dirty, undefined, undefined, false);
      try { this.o.writeControl(`${JSON.stringify({ t: 'dirty', relation: dirty })}\n`); } catch { /* parent gone */ }
    }
    if (this.file?.watermark && this.owner()) this.defer(`${DISPLACED_MARK}${relation}`, this.now()); // as `invalidate` defers its own
  }

  /** One more lag sample waits under `key` (a relation, or `displaced:<relation>` for a displacement's closure), timed from `at` at the earliest. */
  private defer(key: string, at: number): void {
    const mark = this.deferred.get(key);
    if (mark) { mark.first = Math.min(mark.first, at); mark.n++; } else this.deferred.set(key, { first: at, n: 1 });
  }

  /** Not the owner: leaves a line for the owner (at most one a second; the last one waits for its turn). */
  private noteForeign(reason: string): void {
    const wait = FOREIGN_LEASE_MS - (this.now() - this.lastForeign);
    if (wait <= 0) { this.appendForeign(reason); return; }
    if (this.foreignTimer) return;
    this.foreignTimer = setTimeout(() => { this.foreignTimer = null; this.appendForeign(reason); }, wait);
    (this.foreignTimer as { unref?: () => void }).unref?.();
  }

  private appendForeign(reason: string): void {
    this.lastForeign = this.now();
    try { appendFileSync(join(this.o.dir, FOREIGN_FILE), `${JSON.stringify({ at: this.lastForeign, pid: process.pid, reason })}\n`); } catch { /* the owner learns at its next full pass */ }
  }

  /** The owner: takes in the lines other processes' children appended since it last looked. */
  private readForeign(): void {
    if (!this.file || !this.owner()) return;
    try {
      const path = join(this.o.dir, FOREIGN_FILE);
      const size = statSync(path).size;
      if (size < this.foreignOffset) this.foreignOffset = 0;
      if (size === this.foreignOffset) return;
      const buffer = Buffer.alloc(size - this.foreignOffset);
      const fd = openSync(path, 'r');
      try { readSync(fd, buffer, 0, buffer.length, this.foreignOffset); } finally { closeSync(fd); }
      const whole = buffer.subarray(0, buffer.lastIndexOf(10) + 1);
      this.foreignOffset += whole.length;
      for (const line of whole.toString('utf8').split('\n')) {
        if (!line) continue;
        let parsed: { at?: unknown; reason?: unknown } | null = null;
        try { parsed = JSON.parse(line) as { at?: unknown; reason?: unknown } | null; } catch { /* a malformed line counts as a write below */ }
        if (typeof parsed?.at === 'number' && typeof parsed.reason === 'string') this.invalidate(`foreign_write:${parsed.reason}`, undefined, parsed.at + FOREIGN_LEASE_MS);
        else this.invalidate('full_required');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.invalidate('full_required'); // no file: no other writer; any other failure: writes may be unseen
    }
  }

  /** A pass that started at `since` settled these `relations` (or everything, for a full pass). */
  private restore(since: number, relations: string[] | undefined): void {
    const file = this.file!;
    this.changes++;
    if (!relations && this.fullAt !== null && this.fullAt < since) this.fullAt = null;
    if (!relations && this.provisionalAt !== null && this.provisionalAt < since) { this.provisionalAt = null; this.pendingSeal = null; this.confirmedPending = null; }
    for (const [relation, at] of this.dirty) if (at < since && (!relations || relations.includes(relation))) this.dirty.delete(relation);
    const done = this.now();
    for (const [key, mark] of this.deferred) {
      // A later mark is still open, or a full obligation covers every relation: the samples wait for the pass that settles it.
      // A displacement waits for every relation of its closure.
      const relations = key.startsWith(DISPLACED_MARK) ? displacedClosure(key.slice(DISPLACED_MARK.length)) : [key];
      if (relations.some((relation) => this.dirty.has(relation)) || this.fullAt !== null || this.provisionalAt !== null) continue;
      this.deferred.delete(key);
      this.sampleLag(done, done - mark.first, mark.n);
    }
    if (this.fullAt === null && this.provisionalAt === null && this.dirty.size === 0 && !file.watermark.valid) {
      file.watermark = { valid: true, through: new Date(since).toISOString(), invalidated_reason: null };
    }
  }

  /** Adds `count` lag samples of `ms` to the epoch and hourly histograms (hours older than a day are dropped). */
  private sampleLag(at: number, ms: number, count = 1): void {
    const file = this.file!;
    const bucket = lagBucket(Math.max(0, ms));
    const hour = String(Math.floor(at / 3_600_000));
    file.lag.epoch[bucket] = (file.lag.epoch[bucket] ?? 0) + count;
    const hourly = file.lag.hours[hour] ??= [];
    hourly[bucket] = (hourly[bucket] ?? 0) + count;
    for (const h of Object.keys(file.lag.hours)) if (Number(h) < Number(hour) - 24) delete file.lag.hours[h];
  }

  private async apply(e: ApplyEvent): Promise<void> {
    const file = this.file;
    this.changes++;
    this.readForeign();
    const store = this.owner() ? await this.o.store() : null;
    let removed = false;
    const done = (): void => { if (removed) return; removed = true; const i = this.waiting.indexOf(e.committed_at); if (i >= 0) this.waiting.splice(i, 1); };
    if (!file || !store) { done(); this.invalidate(`apply_failed:${this.owner() ? 'addon_unavailable' : 'not_owner'}`); return; }
    let boundary = 'apply';
    try {
      // Held first: the flag is sticky and the primary already holds, so a stop between the two calls leaves the store
      // held, never an owner-only row stored without it.
      if (e.held) await store.holdOwnerOnly(file.seed_id);
      // The fingerprint check comes first: a mismatch is on disk, durably, before the row and its digest are committed.
      // When that write fails nothing is committed, so the store keeps a digest that differs from the primary, and the
      // relation is queued for a dirty pass that repairs the row and checks its fact again (reconcile.ts `checkFacts`).
      // The count stays in memory: counted again by that check, it can only hold criterion 7 failed, never pass it.
      if (e.fp) {
        boundary = 'fingerprint';
        const rust = await store.factFingerprints(e.rows.map((r) => r.fact ?? ''));
        const pairs = e.fp.filter((p): p is FingerprintPair => p !== null);
        const bad = countFingerprintMismatches(pairs, rust);
        file.fingerprints.checked_rows += pairs.length;
        file.fingerprints.mismatches += bad;
        if (bad > 0 && !this.write(true, true)) {
          this.invalidate('fingerprint_unrecorded', e.relation);
          try { this.o.writeControl(`${JSON.stringify({ t: 'dirty', relation: e.relation })}\n`); } catch { /* parent gone */ }
          return;
        }
        boundary = 'apply';
      }
      const result = await store.replaceRelationRows(file.seed_id, e.relation, e.generation, e.keys, e.rows, e.digests);
      file.applied_rows += result.upserted + result.deleted;
      file.last_seq = e.seq;
      if (result.displaced > 0) this.relationDisplaced(e.relation);
      const at = this.now();
      if (e.sample !== false) this.sampleLag(at, at - e.committed_at);
      done(); // off the queue before the watermark moves: what is still queued bounds it
      this.advanceThrough(e.committed_at);
    } catch (error) {
      this.o.onRustError?.(boundary, error);
      this.invalidate(`apply_failed:${errorCode(error)}`);
    } finally { done(); }
  }

  /**
   * Moves a valid watermark after an apply. A batch called later can carry an earlier commit time (commits finish out of
   * call order), so a write up to the latest applied commit time may still be queued, here or in the serving process (`servingFrom`): `through` stops
   * 1 ms before the earliest of them, and it never moves back (a restore or an earlier apply may already claim a later time).
   */
  private advanceThrough(committedAt: number): void {
    const w = this.file!.watermark;
    this.appliedThrough = Math.max(this.appliedThrough, committedAt);
    if (!w.valid || this.marksQueued > 0) return; // a queued mark may name a write the serving side no longer holds: it runs first
    const queued = this.waiting.length ? Math.min(...this.waiting) : Infinity;
    const reach = Math.min(this.appliedThrough, queued - 1, this.servingFrom - 1);
    const current = w.through === null ? -Infinity : Date.parse(w.through);
    if (Number.isFinite(reach) && (!Number.isFinite(current) || reach > current)) w.through = new Date(reach).toISOString();
  }

  private async rpc(e: Extract<FollowEvent, { t: 'rpc' }>): Promise<void> {
    let line: Record<string, unknown>;
    try { line = { t: 'resp', id: e.id, ok: true, value: await this.call(e.method, e.args) }; } catch (error) {
      this.o.onRustError?.(e.method === 'probe' || e.method === 'factCheck' ? 'fingerprint' : 'reconcile', error);
      // The interval this check covered stays unrewritten, so the store still holds the stale facts: coverage goes with them
      // until a pass that starts after this failure repairs and checks them.
      if (e.method === 'factCheck') this.invalidate('fact_fingerprint_failed', 'facts');
      line = { t: 'resp', id: e.id, ok: false, error: { code: errorCode(error), message: errorCode(error), ...carryDetail(error) } }; // a code and allowlisted carry identifiers, never the exception's text: the control channel carries no content
    }
    try { this.o.writeControl(JSON.stringify(line) + '\n'); } catch { /* parent gone */ }
  }

  private async call(method: string, a: Record<string, unknown>): Promise<unknown> {
    const file = this.file;
    if (!file) throw Object.assign(new Error('the store has no seed'), { code: 'not_seeded' });
    if (!this.owner()) throw Object.assign(new Error('another process owns the Rust store'), { code: 'not_owner' });
    // Before the store is acquired: the mark does not use it, and a store that is slow or refused must not leave coverage valid.
    if (method === 'relationDirty') {
      // The serving process found a relation it could not verify (owner-only marks it cannot read in full): dirty here
      // until a pass that reads it in full restores it. `at` is just before the start of the pass that found it, so a
      // resumed run of that pass, which reads the relation again, can settle it; never later than now.
      const reason = typeof a.reason === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(a.reason) ? a.reason : 'relation_dirty';
      const at = typeof a.at === 'number' && Number.isFinite(a.at) ? Math.min(a.at, this.now()) : this.now();
      this.invalidate(reason, a.relation as string, at, undefined, false, false); // no write: no lag sample, no fact write count
      return { ...file.watermark };
    }
    const store = await this.o.store();
    if (!store) throw Object.assign(new Error('the Rust addon is unavailable'), { code: 'addon_unavailable' });
    const id = file.seed_id;
    const lo = (a.lo ?? null) as string | null;
    const hi = (a.hi ?? null) as string | null;
    switch (method) {
      // `continuity` only once this session is known to continue the one before it (no seal waiting for its confirmation).
      case 'state': this.readForeign(); return { ...file.watermark, continuity: this.pendingSeal ? null : this.continuity, pending_seal: this.pendingSeal ? { db_at: this.pendingSeal.db_at } : null };
      case 'confirmSeal': return this.confirmSeal((a.db_at ?? null) as string | null, a.ok === true, typeof a.reason === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(a.reason) ? a.reason : 'refused');
      case 'commitSeal': return this.commitSeal((a.db_at ?? null) as string | null, a.held, store);
      case 'revokeSeal': return this.withdrawConfirmation(typeof a.reason === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(a.reason) ? a.reason : 'refused');
      case 'barrier': return { stamp: this.barrier() };
      case 'seedPlan': return store.seedPlan();
      case 'relationDigest': return store.relationDigest(id, a.relation as string, lo, hi);
      case 'relationEntries': return store.relationEntries(id, a.relation as string, lo, hi, a.limit as number);
      case 'configHeld': return configHeld(store, (error) => this.o.onRustError?.('reconcile', error));
      case 'replaceInterval': {
        this.changes++;
        const result = await store.replaceInterval(id, a.relation as string, a.generation as number, lo, hi, a.rows as ApplyEvent['rows'], a.digests as ApplyEvent['digests']);
        file.applied_rows += result.upserted + result.deleted;
        if (result.displaced > 0) this.relationDisplaced(a.relation as string);
        return result;
      }
      case 'holdOwnerOnly': {
        const wrote = await store.holdOwnerOnly(id);
        if (wrote) this.changes++;
        return wrote;
      }
      case 'allocatorCheck': {
        const checks = await store.allocatorCheck(id, a.primaryMax as Record<string, string | null>);
        file.allocators = { verified: checks.every((c) => c.ok), checked_at: new Date(this.now()).toISOString() };
        // A failed check is on disk, durably, before it is acknowledged, as a failed probe is.
        if (!file.allocators.verified) this.recorded();
        return checks;
      }
      case 'allocatorAdvance': {
        // The engine swap (S5b) raises each counter to at least the primary's high-water mark before it compares.
        const checks = await store.allocatorAdvance(id, a.primaryFloor as Record<string, string | null>);
        file.allocators = { verified: checks.every((c) => c.ok), checked_at: new Date(this.now()).toISOString() };
        return checks;
      }
      case 'probe': {
        const rust = await store.factFingerprints([...PROBE_CORPUS]);
        const { sql, ...meta } = a as { sql: FingerprintPair[] } & Partial<ProbeMeta>;
        file.probe = probeRecord(sql, rust, meta, new Date(this.now()));
        // A probe that did not pass is on disk, durably, before it is acknowledged: a worker killed after the answer
        // never leaves an earlier passing probe behind for a promoted owner to copy.
        if (file.probe.state !== 'pass') this.recorded();
        return file.probe;
      }
      // The same for a reset: the earlier passing probe is off the disk before reconcile moves on.
      case 'probeReset': file.probe = NOT_RUN_PROBE; this.recorded(); return file.probe;
      // The engine swap's store fence (rust/docs/store/swap-fence.md): installed before the authority switch, accepted after the route probe passes.
      case 'swapFence':
        if (!store.swapFence) throw new Error('this Rust store has no swap fence');
        return store.swapFence(a.op as 'install' | 'accept' | 'release' | 'read', a.runId as string | undefined);
      // The managed carry: the child supplies the seed id (`id`), so the caller names the run and the relation only.
      case 'managedCarryPlan': return carryMember(store, 'managedCarryPlan')();
      case 'carryManagedRows': this.changes++; return carryMember(store, 'carryManagedRows')(id, a.runId as string, a.relation as string, a.rows as ApplyEvent['rows'], a.digests as ApplyEvent['digests']);
      case 'carryManagedDelete': this.changes++; return carryMember(store, 'carryManagedDelete')(id, a.runId as string, a.relation as string, a.sorts as string[]);
      case 'carryManagedClear': this.changes++; return carryMember(store, 'carryManagedClear')(id, a.runId as string, a.relation as string);
      case 'carryManagedEntries': return carryMember(store, 'carryManagedEntries')(id, a.relation as string, a.sorts as string[]);
      case 'carryManagedDigest': return carryMember(store, 'carryManagedDigest')(id, a.relation as string);
      case 'carryManagedFinish': {
        this.changes++;
        const floor = sequenceFloorArg(a.primarySequenceFloor);
        const answer = await carryMember(store, 'carryManagedFinish')(id, a.runId as string, primaryNowArg(a.primaryNow), floor);
        checkSequenceFloorHonoured(answer, floor);
        return answer;
      }
      // The facts a reconcile interval repaired, with the primary's fingerprints of each (reconcile.ts `checkFacts`).
      case 'factCheck': {
        const texts = a.texts as string[];
        const sql = a.sql as FingerprintPair[];
        const rust = await store.factFingerprints(texts);
        const bad = sql.length === texts.length ? countFingerprintMismatches(sql, rust) : texts.length;
        file.fingerprints.checked_rows += texts.length;
        file.fingerprints.mismatches += bad;
        // Every check is on disk, durably, before it is acknowledged: a worker killed after the answer keeps a mismatch,
        // and keeps the checked rows of a clean check. When that write fails the check is refused, so reconcile keeps the
        // facts queued; the count stays in memory (it may be counted again by the retry, which can only hold criterion
        // 7 failed, never pass it).
        this.recorded();
        return { checked: texts.length };
      }
      case 'watermark': {
        this.readForeign();
        this.restore(a.since as number, a.relations as string[] | undefined);
        return { ...file.watermark };
      }
      default: throw Object.assign(new Error(`unknown method ${method}`), { code: 'unknown_method' });
    }
  }

  /**
   * The serving process checked the primary for writers since the seal this session took over (seal.ts), first read.
   * Refused, the seal is dropped, the session draws a new continuity (a half-done pass cannot resume across it) and its
   * obligation stays. Confirmed, nothing is published yet: the session stays invalid (`seal_confirm_pending`), with no
   * continuity and its own full obligation, until `commitSeal`, which the serving process sends only after a second
   * read found the primary still quiet. A heartbeat, a forced write or a status read in between shows it invalid.
   */
  private confirmSeal(dbAt: string | null, ok: boolean, reason: string): Watermark & { confirmed: boolean } {
    const file = this.file!;
    this.readForeign();
    const pending = this.pendingSeal;
    if (!pending || pending.db_at !== dbAt || this.confirmedPending) return { ...file.watermark, confirmed: false };
    this.changes++;
    if (!ok) {
      this.dropPendingSeal(reason);
      return { ...file.watermark, confirmed: false };
    }
    this.confirmedPending = { seal: pending, reason: file.watermark.invalidated_reason };
    if (!file.watermark.valid && pending.watermark.valid) file.watermark = { valid: false, through: null, invalidated_reason: SEAL_CONFIRM_PENDING };
    return { ...file.watermark, confirmed: true };
  }

  /**
   * The second phase: the serving process read the primary again after the confirmation and it was still quiet. Only
   * now does the session's own full obligation go, the sealed watermark come back when nothing else is owed, and the
   * continuity become visible (so a half-done pass can resume). Written at once. A commit for another mark, or with no
   * confirmation waiting, drops the seal like a refusal (`seal_commit_mismatch`); so does a store whose settings are no
   * longer the ones (`checked`) the second read compared with the database's, or that cannot list them (`config_changed`).
   */
  private async commitSeal(dbAt: string | null, checked: unknown, store: FollowStore): Promise<Watermark & { confirmed: boolean }> {
    // The settings the store holds now, against the ones the serving process's last check read compared with the
    // database's: a write since (through the owner socket, which reaches this child as no event, or an apply) refuses.
    const now = await configHeld(store, (error) => this.o.onRustError?.('reconcile', error)).catch((): null => null); // silent-read-ok: an unreadable store refuses the commit; a native error is reported first
    const file = this.file!;
    this.readForeign();
    const held = this.confirmedPending;
    if (!held || held.seal !== this.pendingSeal || held.seal.db_at !== dbAt) {
      if (this.pendingSeal || held) { this.changes++; this.dropPendingSeal(SEAL_COMMIT_MISMATCH); this.write(true); }
      return { ...file.watermark, confirmed: false };
    }
    if (!now || !sameHeldConfig(checked, now)) {
      this.changes++;
      this.dropPendingSeal(SEAL_CONFIG_CHANGED);
      this.write(true);
      return { ...file.watermark, confirmed: false };
    }
    this.pendingSeal = null;
    this.confirmedPending = null;
    this.provisionalAt = null;
    this.changes++;
    this.outcome('confirmed', null);
    if (this.fullAt === null && this.dirty.size === 0 && !file.watermark.valid && held.seal.watermark.valid) file.watermark = { ...held.seal.watermark };
    else if (!file.watermark.valid && file.watermark.invalidated_reason === SEAL_CONFIRM_PENDING) file.watermark = { ...file.watermark, invalidated_reason: held.reason };
    this.write(true);
    return { ...file.watermark, confirmed: true };
  }

  /** A seal refused (or a commit that does not match): dropped, a new continuity drawn, the obligation kept, the reason shown. */
  private dropPendingSeal(reason: string): void {
    const file = this.file!;
    this.pendingSeal = null;
    if (this.confirmedPending && file.watermark.invalidated_reason === SEAL_CONFIRM_PENDING) file.watermark = { ...file.watermark, invalidated_reason: this.confirmedPending.reason };
    this.confirmedPending = null;
    this.continuity = randomUUID();
    file.continuity = this.continuity;
    this.outcome('refused', reason);
  }

  /**
   * The serving process saw a write after it confirmed the seal (seal.ts): the confirmation is withdrawn. The watermark
   * is invalid with a full obligation, a new continuity is drawn (as for a refused seal), and status names the reason.
   */
  private withdrawConfirmation(reason: string): Watermark {
    this.readForeign();
    this.pendingSeal = null;
    this.confirmedPending = null;
    this.invalidate('seal_revoked');
    this.continuity = randomUUID();
    this.file!.continuity = this.continuity;
    this.outcome('refused', reason);
    return { ...this.file!.watermark };
  }

  /** Writes fingerprint evidence durably before it is acknowledged; a failed write refuses the call (`fingerprint_unrecorded`). */
  private recorded(): void {
    if (!this.write(true, true)) throw Object.assign(new Error('the fingerprint evidence was not recorded'), { code: 'fingerprint_unrecorded' });
  }

  /**
   * False only when the write was attempted and failed. `durable`: flushed to disk before it returns (`writeFollowerFile`).
   * Every write is durable while the file holds a fingerprint mismatch, a failed probe or a failed allocator check
   * (`holdsVeto`), so no later write (a heartbeat, the close) replaces the flushed evidence with a file a power loss could
   * leave empty. After a promotion every write is also durable and unthrottled until one lands (`promotionUnflushed`).
   */
  private write(force: boolean, durable = false): boolean {
    const file = this.file;
    if (!file || !this.owner()) return true;
    durable ||= holdsVeto(file) || this.promotionUnflushed;
    const at = this.now();
    if (!force && !this.promotionUnflushed && at - this.lastWrite < WRITE_EVERY_MS) return true;
    this.lastWrite = at;
    file.updated_at = new Date(at).toISOString();
    if (this.seal) file.seal = { ...this.seal, at: file.updated_at }; else delete file.seal;
    if (this.deferred.size) file.pending_lag = Object.fromEntries([...this.deferred].map(([relation, mark]) => [relation, { ...mark }])); else delete file.pending_lag;
    file.queue_depth = this.servingQueued + this.depth;
    file.lag_ms = this.waiting.length ? Math.max(0, at - Math.min(...this.waiting)) : 0;
    try { writeFollowerFile(this.o.dir, file, { durable }); } catch { return false; /* a full disk loses the status, never the follower */ }
    this.promotionUnflushed = false;
    return true;
  }
}
