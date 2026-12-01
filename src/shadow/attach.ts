/**
 * Turns shadow mode on for one opened engine (plan PR S1). The engine factory imports this module only when
 * state.json says shadow mode is on for the brain, so a brain that never used it loads none of src/shadow beyond
 * state.ts.
 *
 * Wiring: wrapper (captures reads after the primary answered) -> bounded MirrorQueue (sheds, never blocks) ->
 * ShadowSupervisor (lazy child, restarts, watchdog). The engine's disconnect flushes the counters and ends the
 * child's stdin without waiting.
 */
import type { BrainEngine } from '../core/engine.ts';
import { resolveServeGbrainCommand } from '../core/serve-service.ts';
import type { FollowOptions } from './follow.ts';
import { ShadowFollower } from './follower.ts';
import { openReadSource, type ReadSource } from './read-pool.ts';
import { DRAIN_AT_CLOSE_MS, Reconciler } from './reconcile.ts';
import { LOST_WRITE_UNRECORDED, lostWriteRecorder } from './follow-child.ts';
import { confirmSeal, countSealWrites, readBasis, sealMark, type SealConfirmOutcome, type SealDeps } from './seal.ts';
import { createLsnWatch, makeAskHandler, type LsnWatch } from './checks.ts';
import { epochWatch, readEpochRaw } from './evidence-epoch.ts';
import { pgliteCloseTimeoutMs } from '../core/background-work.ts';
import { hasCapability } from '../core/engine-capabilities.ts';
import { readSeedRecord } from './seed.ts';
import { readFollowerFile } from './follow-status.ts';
import { MirrorQueue, zeroUsage } from './mirror.ts';
import { SampleRegistry } from './samples.ts';
import { readShadowState, writeSampleRate, type ShadowState } from './state.ts';
import { ShadowSupervisor, type ShadowSupervisorOptions } from './supervisor.ts';
import { appendUsage } from './usage.ts';
import { wrapShadowEngine } from './wrapper.ts';
import type { OwnWriteCredit, OwnWriteCreditRecord } from './own-write-credit.ts';
import { createWriteSampler } from './write-capture.ts';
import { recordSampleLost } from './write-compare.ts';
import { WRITE_PROTOCOL, WriterObserver, type WriterIdentity } from './writer-observations.ts';
import { ensureWriterHooks, primaryTakesWriterHooks } from './writer-hooks.ts';
import { ensureCaptureHooks } from './capture-hooks.ts';
import { closeCaptureReader } from './pg-capture.ts';
import { claimOwner } from '../core/persistence/claim-phase.ts';
import { hostIdFor } from '../core/persistence/identity.ts';
import { VERSION } from '../version.ts';

/** How often a long-running process appends its per-operation counts (and once more when its engine disconnects). */
export const USAGE_FLUSH_MS = 60_000;
/** The cap of PR 10623's exit step (`Reconciler.drainDirty`). The close no longer reads it: its one drain is `drainThenStop`, bounded by `DRAIN_AT_CLOSE_MS` (same 2 s). */
export const EXIT_RECONCILE_CAP_MS = 2_000;
/** What a PGLite close still needs after the drain: the pipe flush (supervisor `drainMs`, 2 s) and the database's own close. */
const CLOSE_AFTER_DRAIN_MS = 2_500;

export interface AttachShadowDeps {
  /** argv of the gbrain CLI to spawn; default the running gbrain, never a different one on PATH. */
  gbrainArgv?: string[];
  supervisor?: Partial<ShadowSupervisorOptions>;
  random?: () => number;
  /**
   * Shadow follow: a producer to publish committed primary writes to. When left out and the brain has been seeded
   * (seed.json), the follower applies committed writes to the Rust store (follower.ts) and a reconciler repairs what it
   * missed. A brain with no seed follows nothing.
   */
  follow?: FollowOptions;
  /**
   * True when the shadow child records write comparisons (the locked write tally; `attachShadow` sets it). Left out, no write is sampled and no pre-read is taken,
   * so primary writes pay nothing for evidence that would be dropped.
   */
  recordsWriteComparisons?: boolean;
  /** Tests only: the seal's database checks (seal.ts), so a PGLite lifecycle test can reach the seal the child would take. */
  sealChecks?: { mark: typeof sealMark; confirm: typeof confirmSeal };
  /** Tests only: told each followed transaction whose own writes the wrapper booked (own-write-credit.ts). */
  onOwnWriteCredit?: (record: OwnWriteCreditRecord) => void;
}

export interface AttachedShadow<E extends BrainEngine> {
  engine: E;
  queue: MirrorQueue;
  supervisor: ShadowSupervisor;
  /** Set when the brain is seeded and `follow` was left out. */
  follower?: ShadowFollower;
  reconciler?: Reconciler;
  /** Notes this process's committed writes for swap eligibility (writer-observations.ts). */
  observer: WriterObserver;
  /** The freshness token every sample is captured with (checks.ts `createLsnWatch`). */
  lsnWatch: LsnWatch;
}

/** The token of the seal on disk, if any; a file that cannot be read is no seal. */
function readCarriedToken(dir: string): string | null {
  try { const at = readFollowerFile(dir)?.seal?.db_at; return typeof at === 'string' && at ? at : null; } catch { return null; } // silent-read-ok: no token counts this process's writes only from the confirmation on, so they refuse
}

/** The child's argv for `dir`. */
export function shadowChildArgv(dir: string, gbrainArgv?: string[]): string[] {
  const base = gbrainArgv ?? resolveServeGbrainCommand({ which: () => null });
  return [...base, 'engine', 'shadow', '__child', dir];
}

export function attachShadowParts<E extends BrainEngine>(engine: E, dir: string, state: ShadowState, deps: AttachShadowDeps = {}): AttachedShadow<E> {
  // The seal the last close left, read before this process connects or starts a child: every write this process makes
  // comes after it was on disk, so after the read that produced its token (seal.ts `countSealWrites`).
  const carried = readCarriedToken(dir);
  const supervisor = new ShadowSupervisor({
    dir, argv: shadowChildArgv(dir, deps.gbrainArgv), onDirty: (relation) => reconciler?.markDirty(relation),
    onAsk: (ask) => asks(ask),
    // Each new child is asked once whether the last session's seal holds; deferred, as start() runs inside a send.
    onStart: () => { confirm = undefined; revoking = null; basis = null; setImmediate(() => { if (sealDeps) askConfirm(); }); },
    settle: (): Promise<void> => writes?.settle(2_000) ?? Promise.resolve(), // a disable (shadow stop, a pause, the restart budget) ends the child's input only after this, like a disconnect
    ...deps.supervisor,
  });
  let confirm: Promise<SealConfirmOutcome> | undefined; // the running child's seal confirmation (seal.ts), once asked
  let revoking: string | null = null; // a revocation of that confirmation not yet acknowledged (seal.ts): a close does not seal then
  let sealDeps: SealDeps | undefined; // set once the brain is seeded and has a read source
  // The session's verified point (seal.ts): the counters the follower's state is proven from, set by a committed carried
  // seal or by a full pass whose restore the child acknowledged. A close seals with it, never with a fresh reading.
  // A new child starts with none.
  let basis: string | null = null;
  const samples = new SampleRegistry();
  let generation: () => number | undefined = () => undefined; // the follower's write count, set once it exists
  let behind: () => boolean = () => false; // the follower holds committed writes not yet sent to the child, set once it exists
  let watch: LsnWatch | undefined; // the primary's freshness token, set once the child's read source exists
  const queue = new MirrorQueue({ bound: state.queue_bound, transport: supervisor, samples, generation: () => generation(), lsn: () => watch?.current(), behind: () => behind() });
  const sink = {
    counters: queue.counters,
    offer: (capture: Parameters<MirrorQueue['offer']>[0], op?: string) => queue.offer(capture, op),
    token: () => queue.token(),
    use: (op: string, field: Parameters<MirrorQueue['meter']['note']>[1]) => queue.meter.note(op, field),
    active: () => supervisor.active(),
  };
  // Each call is noted under the epoch current when it happens, and the first call of a class is appended at once.
  queue.meter.bind({
    epoch: epochWatch(dir),
    register: (epoch_id, op) => appendUsage(dir, { ts: new Date().toISOString(), epoch_id, ops: { [op]: zeroUsage() } }),
  });
  const flushUsage = (): void => {
    const taken = queue.meter.take();
    if (!taken) return;
    const ts = new Date().toISOString();
    for (const [i, bucket] of taken.entries()) {
      try { appendUsage(dir, { ts, epoch_id: bucket.epoch_id, ops: bucket.ops }); } catch { queue.meter.restore(taken.slice(i)); return; }
    }
  };
  const usageTimer = setInterval(flushUsage, USAGE_FLUSH_MS);
  usageTimer.unref();
  const seeded = deps.follow === undefined && readSeedRecord(dir)?.digests === true;
  const rpc = <T>(method: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<T> => supervisor.request<T>(method, args, timeoutMs);
  const reads = seeded ? openReadSource(engine) : undefined;
  // The child's questions (checks.ts) read the primary through a source of their own, opened on first use, on a brain that was never seeded.
  let own: ReadSource | undefined;
  const askReads: ReadSource = reads ?? { pauseMs: 0, read: (fn) => (own ??= openReadSource(engine)).read(fn), close: async () => { await own?.close(); } };
  watch = createLsnWatch(askReads);
  void watch.ready(); // the first freshness token, so a sample captured a moment later has one to be held to
  const asks = makeAskHandler({ engine, reads: askReads, dir, rpc, samples, watch, get follower() { return follower; } });
  // The credit the wrapper books a followed transaction's own writes into (own-write-credit.ts): empty until the count is on.
  const credit: OwnWriteCredit = { ledger: null, relations: null, ...(deps.onOwnWriteCredit ? { onCredit: deps.onOwnWriteCredit } : {}) };
  if (reads) {
    const d: SealDeps = { dir, reads, postgres: primaryTakesWriterHooks(state.primary_engine), primary: engine, rpc, revoking: (reason) => { revoking = reason; }, settle: () => Promise.race([follower?.settle(), new Promise<void>((resolve) => { setTimeout(resolve, 2_000).unref?.(); })]).then(() => undefined) };
    sealDeps = d;
    // This process's own writes are counted from the moment the engine is connected (seal.ts `countSealWrites`), so a
    // close can seal over them, and the next start's confirmation over the writes this process made before it. The
    // factory attaches before it connects: the count starts inside connect, before any caller can write; an engine
    // attached once connected starts it at once.
    if (d.postgres) {
      // One count wins: the first to finish, except that the at-once count still running when connect is called gives way
      // to connect's, which keeps the carried token (the engine shares one ledger between them).
      let connecting = false;
      const count = async (from: string | null, atConnect: boolean): Promise<void> => {
        if (d.own) return;
        const own = await countSealWrites(d, from);
        if (!own || !(atConnect || !connecting) || d.own) return;
        d.own = own;
        // From here a followed transaction asks for its count, and the wrapper books what the follower applies.
        const copied = new Set(own.copied ?? []);
        credit.relations = { has: (relation) => copied.has(relation) && follower?.applies(relation) === true };
        credit.ledger = own.ledger ?? null;
      };
      const connect = engine.connect.bind(engine);
      engine.connect = async (...args: Parameters<BrainEngine['connect']>): Promise<void> => { connecting = true; await connect(...args); await count(carried, true); };
      // Already connected, this process may have written before the seal on disk was read: its token is counted only
      // from the confirmation on.
      void count(null, false);
    }
  }
  const askConfirm = (): Promise<SealConfirmOutcome | void> => {
    if (!sealDeps) return Promise.resolve();
    if (!confirm) {
      const asked: Promise<SealConfirmOutcome> = (deps.sealChecks?.confirm ?? confirmSeal)(sealDeps);
      confirm = asked;
      void asked.then((o) => { if (confirm === asked && !o.doubt && typeof o.basis === 'string') basis = o.basis; }, () => undefined);
    }
    return confirm;
  };
  // A write the child will never hear of leaves a line for whichever process owns the store next (follow-child.ts), so no
  // seal is trusted over it. One line a second is enough: the owner reads any line as "a write was lost".
  // A line that cannot be written is retried, and a live child is told at once (which revokes a seal it holds).
  const lost = lostWriteRecorder({
    dir,
    invalidate: (reason) => { if (supervisor.active()) supervisor.send(`${JSON.stringify({ t: 'watermark', valid: false, reason })}\n`); },
  });
  const follower = reads ? new ShadowFollower({
    reads, send: (line) => supervisor.send(line), rpc,
    onDirty: (relation) => reconciler?.markDirty(relation),
    onFirstBatch: () => { void reconciler?.probe().catch(() => undefined); },
    onLost: (reason) => lost.note(reason),
  }) : undefined;
  generation = () => follower?.published;
  behind = () => follower?.inFlight() ?? false;
  const reconciler = reads ? new Reconciler({
    dir, reads, rpc, follower, ready: askConfirm,
    basis: () => (sealDeps ? readBasis(sealDeps) : Promise.resolve(null)),
    onBasis: (token) => { basis = token; },
  }) : undefined;
  reconciler?.startNightly();
  const observer = new WriterObserver({
    primary: engine, dir, identity: () => writerIdentity(engine),
    // A process opened while shadow mode was on outlives `stop`: it notes and repairs hooks only while state.json still says on.
    enabled: () => readShadowState(dir)?.enabled === true,
    ...(primaryTakesWriterHooks(state.primary_engine) ? { beforeFirstNote: async () => { await ensureWriterHooks(engine, dir); await ensureCaptureHooks(engine, dir).catch(() => false); /* a capture that cannot be repaired leaves its samples capture_off, never a failed write */ } } : {}),
  });
  let closing = false;
  engine.registerBeforeDisconnect(async () => {
    const closeStarted = Date.now();
    closing = true; // from here a followed write is captured even after the supervisor stops (a later callback's write): the closed follower records it as lost
    observer.stop();
    let settled = false;
    let drain = false; // whether the exit step runs: only while shadow mode is still on
    try {
      queue.stop(); // delivers the reads still queued, so the child sees them and the counters add up
      if (supervisor.active() && supervisor.childPid !== null) queue.flushStats();
      // Let the follower finish reading what was just committed; a slow read is shed rather than waited on.
      if (follower) settled = await Promise.race([follower.settle().then(() => true), new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), 2_000).unref?.(); })]);
      await writes?.settle(2_000); // a read-back still running then is recorded as lost (`readback_abandoned`), not dropped
      await closeCaptureReader(engine); // the capture reader's own connection (pg-capture.ts)
      // The exit step, only while shadow mode is still on (below): repair the relations still marked dirty, bounded (reconcile.ts drainThenStop).
      drain = readShadowState(dir)?.enabled === true;
    } finally {
      clearInterval(usageTimer);
      flushUsage();
      // The repairs still owed get one bounded wait (they are not lost: a relation left owed is the next session's full pass), then stop.
      // A drain that ended on its bound leaves its pass blocked on a store call, which waiting cannot end (the supervisor stop below does), so the close does not wait for it again: the added wait is the bound, once.
      // PGLite gives the whole close one budget (pgliteCloseTimeoutMs) that the waits above and the pipe flush below also use, so the drain gets what is left of it after them, never more than its own bound.
      const drainMs = state.primary_engine === 'pglite' ? Math.max(0, Math.min(DRAIN_AT_CLOSE_MS, pgliteCloseTimeoutMs() - (Date.now() - closeStarted) - CLOSE_AFTER_DRAIN_MS)) : DRAIN_AT_CLOSE_MS;
      const capped = reconciler && drain ? await reconciler.drainThenStop(drainMs).catch(() => false) : false;
      if (reconciler && !drain) reconciler.stop(); // shadow mode went off: no repair, just the stop
      if (reconciler && !capped) await reconciler.idle(1_000); // a pass in flight stops at its next read and keeps its progress
      follower?.close(); // from here a write is only recorded as lost
      // Seal: tell the child its store holds every write this process committed, so the next session can carry the
      // watermark on (follow-child.ts, seal.ts). Only when the follower finished, holds nothing, and no other writer may
      // be writing unrecorded; the child refuses too when its own checks fail.
      // A close that does not seal tells the child why, so status names the reason.
      try {
        if (follower && sealDeps && supervisor.active() && supervisor.childPid !== null) {
          // A capped drain leaves a relation owed, which no seal is written over; the child's confirmation would queue behind the same stuck repair, so it is not asked.
          let refused: string | null = capped ? 'drain_capped' : !settled ? 'follower_not_settled' : !follower.idle() ? 'follower_not_idle' : !lost.flush() ? LOST_WRITE_UNRECORDED : null;
          let token: string | null = null;
          if (!refused) {
            const pending = Symbol('pending');
            const confirmed = await Promise.race([askConfirm(), new Promise<typeof pending>((resolve) => { setTimeout(() => resolve(pending), 2_000).unref?.(); })]);
            // The mark is the verified point (or the basis of the pass stopped at close), checked against the database now.
            const mark = await (deps.sealChecks?.mark ?? sealMark)(sealDeps, basis ?? reconciler?.inProgressBasis() ?? null);
            // A confirmation left in doubt, or a revoke of it not yet acknowledged, is never sealed over. Nor is one still
            // running: its second read (seal.ts) is what catches another writer that began after its first, and a mark
            // taken now would include that write, so the next session's check would match it.
            if (confirmed === pending) refused = 'seal_confirm_pending';
            else if (confirmed?.doubt) refused = confirmed.doubt;
            else if (revoking) refused = revoking;
            else if ('refused' in mark) refused = mark.refused;
            else if (!follower.idle()) refused = 'follower_not_idle';
            else if (!lost.flush()) refused = LOST_WRITE_UNRECORDED;
            else token = mark.token;
          }
          supervisor.send(JSON.stringify(refused ? { t: 'seal', db_at: null, refused } : { t: 'seal', db_at: token }) + '\n');
        }
      } catch { /* no seal: the next session starts with a full pass owed, as after a crash */ }
      await supervisor.drain(); // the CLI is about to exit and Bun drops what its pipe still holds: wait (bounded) for it to flush; stop() writes down how many samples were sent, so the child counts any it never got
      supervisor.stop();
      await reads?.close().catch(() => undefined);
      if (askReads !== reads) await askReads.close().catch(() => undefined);
    }
  });
  const follow = follower ? { sink: follower, active: () => closing || supervisor.active() } : deps.follow;
  const onCommittedWrite = () => observer.note();
  // Write comparisons need the seeded store's epoch to count under (a brain that was never seeded samples no writes), a recorder for their outcomes (the child's locked tally) and a read the
  // serving process can bound: Postgres stops it with a server-side statement timeout; PGLite has one connection and a running statement cannot be cancelled, so a PGLite brain samples no writes.
  // A sample the pipe refuses, or a read-back left running at disconnect, is recorded for the owner child to count `uncomparable`: one line appended without a lock to this process's own file (this process never
  // writes the tally, whose lock could stall a write; see recordLost). With no epoch yet there is no lost line to write: the count is owed in a record of its own instead (samplerLossHooks).
  const sampling = reads && deps.recordsWriteComparisons && hasCapability(engine, 'postgres_admin');
  const writes = sampling ? createWriteSampler({ rate: writeSampleRate(state), random: deps.random, send: (line, token) => supervisor.send(line, token), reserve: () => supervisor.reserve(), release: (token) => supervisor.release(token), generation: writeGeneration(follower), active: () => supervisor.active(), owe: (n) => supervisor.owe(n), ...samplerLossHooks(dir, supervisor) }) : undefined;
  void writes?.prepare(engine).catch(() => undefined); // the capture reader's first tick: a write before it is capture_unbounded
  return { engine: wrapShadowEngine(engine, sink, { sampleRate: state.sample_rate, random: deps.random, follow, onCommittedWrite, writes, ownWrites: credit }), queue, supervisor, follower, reconciler, observer, lsnWatch: watch };
}

/**
 * The sampler's two ways to write down a sample it could not send: a lost line under the current epoch (`lost`), or else an owed record (`refuse`, supervisor.ts `oweRefused`). The owed record needs no epoch and no running worker, so a sample
 * refused before the first worker opened an epoch, or as its send found shadow mode turned off, is owed durably and the next owner worker books it (`receipt_orphaned`); it never waits in memory for a line that may not come.
 */
export function samplerLossHooks(dir: string, supervisor: Pick<ShadowSupervisor, 'oweRefused'>): { refuse: (n: number) => boolean; lost: (reason: string, n?: number) => boolean } {
  return { refuse: (n) => supervisor.oweRefused(n), lost: (reason, n = 1) => { const epoch = readEpochRaw(dir)?.epoch_id; return epoch !== undefined && recordSampleLost(dir, epoch, reason, n); } };
}

/** The write sampler's count of this process's writes that can change a compared row (follower.pageLinkWrites, not every batch: `published` stays what the stable rerun in checks.ts reads). */
export const writeGeneration = (follower: { pageLinkWrites: number } | undefined): (() => number | undefined) => () => follower?.pageLinkWrites;

/** This process's writer identity: the engine's host id, the name its pools give their connections, its kind, version. */
export function writerIdentity(engine: BrainEngine): WriterIdentity {
  const owner = claimOwner();
  // The same text db.ts gbrainApplicationName() gives the pools (pinned by a test), without loading the driver here.
  const applicationName = `gbrain ${owner.kind}:${owner.pid}:${(owner.nonce ?? '').slice(0, 8)}`.slice(0, 63);
  return { hostId: hostIdFor(engine), applicationName, processKind: owner.kind, gbrainVersion: VERSION, writeProtocol: WRITE_PROTOCOL };
}

/** The engine factory's entry point: the wrapped engine. */
export function attachShadow<E extends BrainEngine>(engine: E, dir: string, state: ShadowState): E {
  return attachShadowParts(engine, dir, state, { recordsWriteComparisons: true }).engine;
}
