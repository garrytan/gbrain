/**
 * #6317 (B1): one full persistence consumer per host, as a preference.
 *
 * A resident process (`sync`, `jobs`, `autopilot`, `mcp`) that would start a
 * consumer first asks the database whether a live full consumer already runs
 * on this host (consumer-heartbeat.ts). If one does, this process becomes a
 * waiter: it keeps the consumer's whole external surface so `awaitWrite` and
 * every other caller work unchanged, but it claims nothing and writes no
 * heartbeat row; its writes are published by the owner and reach it through
 * the ordinary receipt polls. A `serve` always starts full and short-lived
 * foreground commands (`put`, `import`, `cli`, ...) keep their own consumer
 * (service.ts decides; this class never sees them).
 *
 * Mode machine (`ConsumerMode`):
 *
 *               start()
 *                 │
 *            ┌────▼────┐  switch off · no live owner · probe error · 3 probe timeouts · forced
 *            │ probing ├──────────────────────────────────────────────────────────────┐
 *            └────┬────┘                                                              │
 *                 │ live full resident owner (not this process, not wedged)           │
 *          ┌──────▼──────┐  owner lapsed 60 s · wedged · not full · stopped 30 s  ┌───▼───┐
 *     ┌───►│ waiter_only ├────────────────────────────────────────────────────►┐  │ full  │  (never demoted)
 *     │    └──────▲──────┘                                                     │  └───▲───┘
 *     │           │ promote() (forced: --no-delegate, skew fallback) ─────────────────┘
 *     │           │                                                            │
 *     │    owner's row `full`, live and healthy for 3 consecutive ticks  ┌─────▼────┐
 *     └──────────────────────────────────────────────────────────────────┤ promoted │
 *                           drain back (finish in-flight, claim nothing) └──────────┘
 *
 * Every transition is decided by one indexed read of `persistence_consumers`
 * per tick, single-flight under the consumer's phase deadline, backing off
 * with the consumer's idle delay. `stop()` cancels and awaits the in-flight
 * probe before the engine closes; a result that lands after `stop()` is
 * dropped. Only a consumer that was promoted drains back, and only for an
 * owner whose row says `full` (an elected owner, never another promoted
 * waiter), so a promotion storm after a heartbeat outage converges and two
 * consumers that both started full stay full until one exits (doctor names
 * them). PGLite admits one process, so the probe is inert there and the
 * consumer goes full on its first tick.
 *
 * GST-4230: an owner whose row is gone stopped cleanly (its `stop()` deletes the row; a crash leaves it to lapse),
 * which is usually a restart, so the waiter keeps deferring for `OWNER_RESTART_GRACE_MS` and adopts a successor that
 * registers inside it with no promotion. A process the operator's autopilot pause holds (`held`: autopilot and the
 * jobs worker) never promotes and never starts full on an unanswered probe; it keeps deferring until the pause clears.
 */
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import { LANE_BUSY, type ConsumerStatus, type PersistenceConsumer, type PersistenceConsumerLike } from './consumer.ts';
import {
  CONSUMER_LAPSED_MS, CONSUMER_LIVE_MS, consumerIdentity, consumerRowProvablyDead, consumerWedged, listHostConsumers, RESIDENT_CONSUMER_KINDS, startConsumerHeartbeat,
  type ConsumerHeartbeat, type ConsumerPool, type ConsumerProcessIdentity, type ListedConsumer,
} from './consumer-heartbeat.ts';
import { DEFAULT_PREPARATION_POLICY } from './preparation-budget.ts';
import { consumerConnectionRoute, consumerOnDirectLane, consumerStatementEngine } from './consumer-lane.ts';
import { readWriteSwitchSnapshot } from './switches.ts';
import { processOrigin, rustMultiuserEngine, startHostRegistration, type HostRegistrationHandle } from './host-registration.ts';
import { withoutSessionScope } from '../rust-engine/access-self-check.ts';

export type ConsumerMode = 'probing' | 'full' | 'waiter_only' | 'promoted';
/** Consecutive ticks a recovered owner must look healthy before a promoted consumer drains back. */
export const DRAIN_BACK_HEALTHY_TICKS = 3;
/** Consecutive probe timeouts before the consumer stops waiting for an answer and starts full. */
export const PROBE_TIMEOUT_MISSES = 3;
/** How long a waiter keeps deferring to an owner that stopped cleanly (its row removed) before it promotes. */
export const OWNER_RESTART_GRACE_MS = CONSUMER_LIVE_MS;

let ownConsumerForced: string | null = null;
/**
 * B1d: the process-level escape hatch (`gbrain sync --no-delegate`, or the skew fallback when an older `serve` cannot take a
 * hand-off): every consumer this process starts from now on is full, and a waiter-only consumer already made promotes.
 */
export function forceOwnConsumer(reason: string): void { ownConsumerForced = reason; }
export function ownConsumerForcedReason(): string | null { return ownConsumerForced; }
/** Test seam. */
export function resetOwnConsumerForTest(): void { ownConsumerForced = null; }

/**
 * The owner-socket role of an engine that has one (the Rust engine: `owner` when this process opened the store,
 * `client` when it reaches the owner over its socket, null mid-election), or undefined for an engine with no owner
 * socket (PGLite, Postgres, and a Rust client of a brain server).
 *
 * A client of a brain server (multi-user trunk, rust-engine/served/engine.ts) never elects, so its `ownerRole` stays null
 * for good; read as mid-election, its consumer would back off forever and every write it admits would stay queued
 * (`write_pending`). Its transactions cross protocol v3, unlike the owner socket's, so it publishes what it admits with
 * the full consumer it ran before the owner-role rule.
 */
export function ownerSocketRole(engine: object): 'owner' | 'client' | null | undefined {
  if (!('ownerRole' in engine) || (engine as { servedClient?: unknown }).servedClient === true) return undefined;
  return (engine as { ownerRole: 'owner' | 'client' | null }).ownerRole;
}

/** The owner a waiter defers to, as its status and the `writer_pending` envelope name it. */
export interface ElectedOwner { kind: string; pid: number; nonce: string; pid_ns: string | null; version: string; started_at: string; renewed_age_ms: number;
  restart_required: boolean; root_barrier_age_ms: number | null; mode: string }

/**
 * The owner to defer to among `rows`, or null: a resident-kind row that is not this process, in mode `full` or `promoted`,
 * not wedged and live (renewed within `CONSUMER_LIVE_MS`); the current owner is kept while it is merely stale (under
 * `CONSUMER_LAPSED_MS`), so one slow renewal does not promote every waiter on the host. #6650: a row whose process this
 * one can prove dead (`consumerRowProvablyDead`) is never elected or kept, however recently it renewed.
 */
export function electOwner(rows: readonly ListedConsumer[], current: Pick<ListedConsumer, 'pid' | 'nonce'> | null, ceilingMs: number,
  self: ConsumerProcessIdentity = consumerIdentity()): ListedConsumer | null {
  const eligible = rows.filter(row => !(row.pid === self.pid && row.nonce === self.nonce) && RESIDENT_CONSUMER_KINDS.includes(row.kind)
    && (row.mode === 'full' || row.mode === 'promoted') && !consumerWedged(row, ceilingMs) && !consumerRowProvablyDead(row, self));
  const kept = current ? eligible.find(row => row.pid === current.pid && row.nonce === current.nonce && row.renewed_age_ms < CONSUMER_LAPSED_MS) : undefined;
  if (kept) return kept;
  return eligible.find(row => row.renewed_age_ms < CONSUMER_LIVE_MS) ?? null;
}
const ownerOf = (row: ListedConsumer): ElectedOwner => ({ kind: row.kind, pid: row.pid, nonce: row.nonce, pid_ns: row.pid_ns, version: row.version, started_at: row.started_at,
  renewed_age_ms: row.renewed_age_ms, restart_required: row.restart_required, root_barrier_age_ms: row.root_barrier_age_ms, mode: row.mode });

export interface WaiterOnlyConsumerOpts {
  /** The gbrain command this process runs (`claimOwnerKind()`); resident kinds only reach this class. */
  kind: string;
  hostId: string;
  pollMs?: number;
  idleMaxMs?: number;
  /** Deadline of one probe (the consumer's phase deadline). */
  phaseMs?: number;
  /** Test seams: the consumer rows of this host, the switch, the ceiling, the heartbeat cadence and the log sink. */
  readConsumers?: (signal: AbortSignal) => Promise<ListedConsumer[]>;
  singleConsumer?: () => Promise<boolean>;
  ceilingMs?: () => Promise<number>;
  heartbeatEveryMs?: number;
  /** The host registration lease's time to live (ms; default HOST_FENCE_TTL_MS): multi-user Rust only, a test seam. */
  hostLeaseTtlMs?: number;
  pool?: () => ConsumerPool | null;
  log?: (line: string) => void;
  /** The reason this process may not take over the owner's work right now (the operator's autopilot pause), or null. */
  held?: () => string | null;
  /** Test seam: the monotonic clock (milliseconds) the restart grace reads. */
  now?: () => number;
}

export class WaiterOnlyConsumer implements PersistenceConsumerLike {
  private _mode: ConsumerMode = 'probing';
  private inner: PersistenceConsumer | undefined;
  private heartbeat: ConsumerHeartbeat | undefined;
  /** The host registration of a full consumer on a multi-user Rust brain (host-registration.ts); none elsewhere. */
  private registration: HostRegistrationHandle | undefined;
  private owner: ListedConsumer | null = null;
  /** The owner this waiter last deferred to, kept for its log lines once the election finds it stopped or lapsed. */
  private departedOwner: ListedConsumer | null = null;
  private healthyOwnerTicks = 0;
  private probeTimeouts = 0;
  /** When this waiter first saw its owner's row gone (a clean stop); undefined while an owner is elected. */
  private ownerGoneAt: number | undefined;
  private heldLogged = false;
  private stopping = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private tickPromise: Promise<void> | undefined;
  private transition: Promise<void> | undefined;
  private delayMs: number;
  private wakeRequested = false;
  private overlapRead: Promise<void> | undefined;
  private readonly self = consumerIdentity();
  /** The probe reads through the consumer's statement route (the direct lane when the engine has one). */
  private readonly statements: BrainEngine;
  constructor(readonly engine: BrainEngine, readonly config: GBrainConfig, private readonly makeConsumer: () => PersistenceConsumer, private readonly opts: WaiterOnlyConsumerOpts) {
    this.delayMs = opts.pollMs ?? 250;
    this.statements = consumerStatementEngine(engine);
  }
  get mode(): ConsumerMode { return this._mode; }
  /** The owner this process defers to (waiter-only), or null. */
  electedOwner(): ElectedOwner | null { return this.owner ? ownerOf(this.owner) : null; }
  start(): void {
    this.stopping = false;
    // A Rust brain in multi-user mode has clients on several hosts, so it elects like Postgres (audit row B8). That is the
    // process whose open store runs multi-user; a client of an owner has no open store and follows the owner role below.
    const multiuser = rustMultiuserEngine(this.engine);
    // An engine with an owner socket (Rust) follows its owner role on every tick, so a client never consumes.
    if (!multiuser && ownerSocketRole(this.engine) !== undefined) { this.schedule(0); return; }
    const elects = this.engine.kind === 'postgres' || multiuser;
    if (!elects || ownConsumerForced !== null) { this.becomeFull('full', !elects ? 'single_process_engine' : `forced:${ownConsumerForced}`); return; }
    this.schedule(0);
  }
  private schedule(ms: number): void {
    if (this.stopping || this._mode === 'full') return;
    if (this.tickPromise) { if (ms === 0) this.wakeRequested = true; return; }
    if (this.timer) clearTimeout(this.timer);
    // A wake from inside a session call must not carry that call's session into the probe (access-self-check.ts).
    this.timer = withoutSessionScope(() => setTimeout(() => { this.timer = undefined; void this.probeTick(); }, ms));
    this.timer.unref?.();
  }
  /** The full consumer's tick once this process consumes; a probe tick while it decides. */
  tick(afterProgress = false): Promise<void> {
    return this.inner ? this.inner.tick(afterProgress) : this.probeTick();
  }
  /** One probe tick (single-flight); the timer calls it. */
  probeTick(): Promise<void> {
    if (this.tickPromise) return this.tickPromise;
    this.tickPromise = withoutSessionScope(() => this.doTick()).catch(() => undefined).finally(() => {
      this.tickPromise = undefined;
      if (this.stopping || this._mode === 'full') return;
      const next = this.wakeRequested ? 0 : this.delayMs;
      this.wakeRequested = false;
      this.schedule(next);
    });
    return this.tickPromise;
  }
  private backoff(): void { this.delayMs = Math.min(Math.max(this.delayMs, this.opts.pollMs ?? 250) * 2, Math.max(this.opts.pollMs ?? 250, this.opts.idleMaxMs ?? 5000)); }
  private log(line: string): void {
    if (this.opts.log) { this.opts.log(line); return; }
    process.stderr.write(`[persistence] ${line}; fix: gbrain sources writer status --json; docs: docs/guides/live-sync.md#one-consumer-per-host\n`);
  }
  /**
   * GST-4230: a probing process the pause holds claims nothing instead of starting full; true when it did. With no live
   * owner it waits as a waiter (it promotes once the pause clears); after an unanswered probe it keeps probing, so the
   * probe's own fallback still runs once the pause clears.
   */
  private holdInsteadOfConsuming(why: string, mode: 'probing' | 'waiter_only'): boolean {
    const hold = this.opts.held?.() ?? null;
    if (hold === null) return false;
    this._mode = mode;
    if (!this.heldLogged) {
      this.heldLogged = true;
      this.log(`phase=consumer_probe reason=held_by_pause message="${why}, but this ${this.opts.kind} process is paused (${hold.replace(/\s+/g, ' ').slice(0, 160)}); it claims nothing until the pause clears"`);
    }
    this.backoff();
    return true;
  }
  private async doTick(): Promise<void> {
    if (this.stopping || this._mode === 'full') return;
    // A multi-user Rust owner elects among the hosts' consumers like Postgres (start()), so the owner-role rule is for the rest.
    const role = rustMultiuserEngine(this.engine) ? undefined : ownerSocketRole(this.engine);
    if (role !== undefined) {
      // The Rust engine: one process owns the store and runs the brain's one consumer. A client reaches it over the
      // owner socket, where transactions do not cross, so it can never publish: it submits, waits and claims nothing,
      // whatever persistence.single_consumer says (the setting's one-consumer rule always holds here, as on PGLite).
      // When an election makes this process the owner, it consumes.
      if (role === 'owner') { await this.becomeFull(this._mode === 'probing' ? 'full' : 'promoted', this._mode === 'probing' ? 'single_process_engine' : 'owner_lapsed'); return; }
      if (role === 'client' && this._mode === 'probing') {
        this._mode = 'waiter_only';
        this.log('phase=consumer_probe reason=waiter_only message="this process reaches the brain\'s owner over its socket; the owner\'s consumer publishes, and this process claims nothing"');
      }
      this.backoff();
      return;
    }
    if (ownConsumerForced !== null) { await this.becomeFull('full', `forced:${ownConsumerForced}`); return; }
    const cancel = new AbortController();
    const timer = setTimeout(() => cancel.abort(new Error('probe_timeout')), this.opts.phaseMs ?? 5000);
    // The deadline settles the await itself: a round-trip the pooler never completes (the #6278 class) must not park the probe.
    const bounded = <T>(work: Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(cancel.signal.reason);
      if (cancel.signal.aborted) { onAbort(); return; }
      cancel.signal.addEventListener('abort', onAbort, { once: true });
      work.then(resolve, reject).finally(() => cancel.signal.removeEventListener('abort', onAbort));
    });
    let rows: ListedConsumer[];
    let ceiling: number;
    try {
      if (this._mode === 'probing') {
        const on = await bounded(this.opts.singleConsumer ? this.opts.singleConsumer() : readWriteSwitchSnapshot(this.statements, { signal: cancel.signal }).then(s => s.switches.single_consumer));
        if (this.stopping) return;
        if (!on) { await this.becomeFull('full', 'single_consumer_off'); return; }
      }
      ceiling = await bounded(this.opts.ceilingMs ? this.opts.ceilingMs() : readWriteSwitchSnapshot(this.statements, { signal: cancel.signal }).then(s => s.preparation.ceilingMs, () => DEFAULT_PREPARATION_POLICY.ceilingMs));
      rows = await bounded(this.opts.readConsumers ? this.opts.readConsumers(cancel.signal) : listHostConsumers(this.statements, this.opts.hostId, { signal: cancel.signal, direct: consumerOnDirectLane(this.engine) }));
    } catch (error) {
      if (this.stopping) return;
      if (cancel.signal.aborted) {
        // The database did not answer in time: stay in this mode for this tick; after three misses a probing consumer starts full.
        if (++this.probeTimeouts >= PROBE_TIMEOUT_MISSES && this._mode === 'probing') {
          if (this.holdInsteadOfConsuming(`no answer in ${PROBE_TIMEOUT_MISSES} probes`, 'probing')) return;
          this.log(`phase=consumer_probe reason=probe_timeout message="no answer in ${PROBE_TIMEOUT_MISSES} probes; running own consumer"`); await this.becomeFull('full', 'probe_timeout'); }
        else this.backoff();
        return;
      }
      // A read the database cannot answer (an older schema, a refused statement): today's behaviour, one log line.
      if (this._mode === 'probing') {
        const message = error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 200) : String(error);
        if (this.holdInsteadOfConsuming(`the probe failed (${message})`, 'probing')) return;
        this.log(`phase=consumer_probe reason=probe_failed message="${message}; running own consumer"`); await this.becomeFull('full', 'probe_failed');
      }
      else this.backoff();
      return;
    } finally { clearTimeout(timer); }
    if (this.stopping) return;
    this.probeTimeouts = 0;
    const owner = electOwner(rows, this.owner ?? this.departedOwner, ceiling, this.self);
    if (this._mode === 'probing') {
      if (!owner) {
        // GST-4230: a held process starting with no live owner waits as a waiter; once the pause clears it promotes, and drains back to a serve.
        if (!this.holdInsteadOfConsuming('no live owner', 'waiter_only')) await this.becomeFull('full', 'no_live_owner');
        return;
      }
      this.owner = owner; this._mode = 'waiter_only'; this.heldLogged = false;
      this.log(`phase=consumer_probe reason=waiter_only message="deferring to ${owner.kind} pid ${owner.pid} on this host; this process claims nothing"`);
      this.backoff();
      return;
    }
    if (this._mode === 'waiter_only') {
      const was = this.owner ?? this.departedOwner;
      if (owner) {
        if (this.ownerGoneAt !== undefined && was && !(owner.pid === was.pid && owner.nonce === was.nonce)) {
          this.log(`phase=consumer_probe reason=owner_replaced message="deferring to ${owner.kind} pid ${owner.pid}, which registered after ${was.kind} pid ${was.pid} stopped; this process claims nothing"`);
        }
        this.owner = owner; this.departedOwner = null; this.ownerGoneAt = undefined; this.heldLogged = false; this.backoff(); return;
      }
      // The election found no owner, so status and writer_pending name none; the departed one stays for the log lines.
      if (this.owner) { this.departedOwner = this.owner; this.owner = null; }
      const stopped = was !== null && !rows.some(row => row.pid === was.pid && row.nonce === was.nonce);
      if (stopped) {
        const now = this.opts.now?.() ?? performance.now();
        if (this.ownerGoneAt === undefined) {
          this.ownerGoneAt = now;
          this.log(`phase=consumer_probe reason=owner_restarting message="${was.kind} pid ${was.pid} stopped; deferring up to ${OWNER_RESTART_GRACE_MS / 1000} s for a successor before consuming"`);
        }
        if (now - this.ownerGoneAt < OWNER_RESTART_GRACE_MS) { this.backoff(); return; }
      }
      const hold = this.opts.held?.() ?? null;
      if (hold !== null) {
        if (!this.heldLogged) {
          this.heldLogged = true;
          this.log(`phase=consumer_probe reason=held_by_pause message="${was ? `${was.kind} pid ${was.pid} is gone` : 'no live owner'}, but this ${this.opts.kind} process is paused (${hold.replace(/\s+/g, ' ').slice(0, 160)}); it claims nothing until the pause clears"`);
        }
        this.backoff();
        return;
      }
      const state = !was ? 'no live owner' : stopped ? `${was.kind} pid ${was.pid} stopped and no successor registered within ${OWNER_RESTART_GRACE_MS / 1000} s`
        : `${was.kind} pid ${was.pid} is ${was.renewed_age_ms >= CONSUMER_LAPSED_MS ? 'lapsed' : was.restart_required ? 'restart_required' : 'wedged or gone'}`;
      this.log(`phase=consumer_probe reason=owner_lapsed promoted_to_consumer message="${state}"`);
      this.ownerGoneAt = undefined; this.heldLogged = false; this.departedOwner = null;
      await this.becomeFull('promoted', 'owner_lapsed');
      return;
    }
    // promoted: drain back once an elected (`full`) owner has been live and healthy for three consecutive ticks.
    if (owner && owner.mode === 'full') {
      this.owner = owner;
      if (++this.healthyOwnerTicks >= DRAIN_BACK_HEALTHY_TICKS) { await this.drainBack(owner); return; }
    } else { this.healthyOwnerTicks = 0; if (owner) this.owner = owner; }
    this.backoff();
  }
  private becomeFull(mode: 'full' | 'promoted', reason: string): Promise<void> {
    if (this.transition) return this.transition;
    this.transition = (async () => {
      if (this.stopping || this.inner) return;
      // A multi-user Rust brain: this process is full only once it holds its host lease (the fence every claim carries);
      // while another live process holds it, keep probing, never advertise full (host-registration.ts).
      let registration: HostRegistrationHandle | undefined;
      if (rustMultiuserEngine(this.engine)) {
        registration = startHostRegistration(this.engine, { hostId: this.opts.hostId, everyMs: this.opts.heartbeatEveryMs, ttlMs: this.opts.hostLeaseTtlMs,
          origin: processOrigin(this.opts.hostId, `local_consumer:${this.opts.kind}`, this.self), self: this.self,
          ...(reason.startsWith('forced:') ? { forcedNonce: this.self.nonce } : {}),
          onLost: () => { void this.demote('host_lease_lost'); } });
        if (!(await registration.first) || this.stopping) {
          await registration.stop();
          if (!this.stopping) { this.backoff(); this.schedule(this.delayMs); }
          return;
        }
      }
      this._mode = mode;
      this.healthyOwnerTicks = 0;
      const inner = this.makeConsumer();
      this.inner = inner;
      this.heartbeat = startConsumerHeartbeat(this.engine, this.opts.hostId, { kind: this.opts.kind, mode: () => this._mode, everyMs: this.opts.heartbeatEveryMs, deadlineMs: this.opts.phaseMs, identity: this.self,
        report: () => ({ restart_required: inner.restartRequired(), root_barrier_age_ms: inner.oldestRootBarrierAgeMs(), pool: this.opts.pool?.() ?? null }) });
      this.registration = registration;
      inner.start();
      if (mode === 'full') { if (this.timer) clearTimeout(this.timer); this.timer = undefined; }
      if (reason !== 'no_live_owner' && reason !== 'single_consumer_off' && reason !== 'single_process_engine') this.log(`phase=consumer_probe reason=${mode} message="${reason}"`);
      if (reason.startsWith('forced:')) this.overlapRead = this.reportServeOverlap(reason);
    })().finally(() => { this.transition = undefined; });
    return this.transition;
  }
  /** #6543: a forced consumer skipped the election, so it says once when a live serve consumer of this host claims beside it. */
  private async reportServeOverlap(reason: string): Promise<void> {
    try {
      const signal = AbortSignal.timeout(this.opts.phaseMs ?? 5000);
      const rows = await (this.opts.readConsumers ? this.opts.readConsumers(signal) : listHostConsumers(this.statements, this.opts.hostId, { signal, direct: consumerOnDirectLane(this.engine) }));
      const serve = rows.find(row => row.kind === 'serve' && !(row.pid === this.self.pid && row.nonce === this.self.nonce) && row.renewed_age_ms < CONSUMER_LIVE_MS);
      if (serve) this.log(`phase=consumer_probe reason=two_consumers_on_host message="this ${this.opts.kind} process consumes beside serve pid ${serve.pid} on this host (${reason}); both claim writes until one exits"`);
    } catch { /* best-effort: doctor's two_consumers_on_host reports the overlap too */ }
  }
  private drainBack(owner: ListedConsumer): Promise<void> {
    if (this.transition) return this.transition;
    this.transition = (async () => {
      const inner = this.inner;
      if (!inner || this.stopping) return;
      this.log(`phase=consumer_probe reason=drained_back message="${owner.kind} pid ${owner.pid} is live again; finishing in-flight work, then deferring"`);
      // stop() finishes in-flight tasks and claims nothing new; the heartbeat row goes with it.
      await inner.stop();
      await this.heartbeat?.stop();
      await this.registration?.stop();
      if (this.inner === inner) { this.inner = undefined; this.heartbeat = undefined; this.registration = undefined; this._mode = 'waiter_only'; this.owner = owner; this.departedOwner = null; this.healthyOwnerTicks = 0; }
    })().finally(() => { this.transition = undefined; });
    return this.transition;
  }
  /** Multi-user Rust: the host lease was lost to another process; finish in-flight work, claim nothing new, probe again. */
  private demote(reason: string): Promise<void> {
    if (this.transition) return this.transition.then(() => this.demote(reason));
    this.transition = (async () => {
      const inner = this.inner;
      if (!inner || this.stopping) return;
      this.log(`phase=consumer_probe reason=${reason} message="another process holds this host's lease; finishing in-flight work, then probing"`);
      await inner.stop();
      await this.heartbeat?.stop();
      await this.registration?.stop();
      if (this.inner === inner) { this.inner = undefined; this.heartbeat = undefined; this.registration = undefined; this._mode = 'probing'; this.owner = null; this.healthyOwnerTicks = 0; }
    })().finally(() => { this.transition = undefined; if (!this.stopping && this._mode === 'probing') this.schedule(0); });
    return this.transition;
  }
  /** B1d: a waiter-only (or probing) consumer becomes full now and never drains back. */
  promote(reason = 'promote'): Promise<void> {
    if (this.inner) { this._mode = 'full'; if (this.timer) clearTimeout(this.timer); this.timer = undefined; return Promise.resolve(); }
    return this.becomeFull('full', reason);
  }
  wake(ownAdmission = false): void {
    if (this.inner) { this.inner.wake(ownAdmission); return; }
    // A waiter claims nothing; the wake only brings the next probe forward so a lapsed owner is noticed sooner.
    this.delayMs = this.opts.pollMs ?? 250;
    this.schedule(0);
  }
  holds(id: string): boolean { return this.inner?.holds(id) ?? false; }
  foregroundCompletions(worktreeId: string): number { return this.inner?.foregroundCompletions(worktreeId) ?? 0; }
  onLane<T>(run: (transaction: <R>(fn: (tx: BrainEngine) => Promise<R>) => Promise<R>) => Promise<T>): Promise<T | typeof LANE_BUSY> {
    return this.inner ? this.inner.onLane(run) : Promise.resolve(LANE_BUSY);
  }
  restartRequired(): boolean { return this.inner?.restartRequired() ?? false; }
  status(): ConsumerStatus {
    const election = { mode: this._mode, kind: this.opts.kind, owner: this.electedOwner(), heartbeat_failures: this.heartbeat?.failures ?? 0 };
    if (this.inner) return { ...this.inner.status(), consumer_election: election };
    return { accepting: !this.stopping, active_preparations: 0, active_worktrees: 0, restart_required: false, sampled_at: new Date().toISOString(),
      observation_scope: 'current_process_reset_on_restart', connection: consumerConnectionRoute(this.engine), consumer_election: election };
  }
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    await this.tickPromise;
    await this.transition;
    await this.overlapRead;
    await this.inner?.stop();
    await this.heartbeat?.stop();
    await this.registration?.stop();
  }
}
