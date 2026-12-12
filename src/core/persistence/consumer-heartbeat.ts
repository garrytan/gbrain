/**
 * #6317 (B1a, B3): the per-process heartbeat of a full persistence consumer and
 * the probe a resident process runs before starting its own.
 *
 * One row per process in `persistence_consumers` (migration v222), keyed by
 * `(host_id, pid, nonce)`: the nonce is random per process and `pid_ns` is the
 * pid-namespace inode, so a reused pid after a container restart, or the same
 * pid in two namespaces sharing one `GBRAIN_HOME`, is never mistaken for the
 * same consumer. `renewed_at` is the liveness signal: live within
 * `CONSUMER_LIVE_MS`, lapsed at `CONSUMER_LAPSED_MS`, and each renewal deletes
 * this host's rows lapsed longer than `CONSUMER_PURGE_MS` in the same statement
 * (a data-modifying CTE; idempotent, no lock). The row also carries the owner's
 * own wedge report (`restart_required`, the age of its oldest abandoned root
 * barrier) and its identity file paths, so a waiter and doctor judge the owner
 * from the database alone, never from a socket or its filesystem.
 *
 * The heartbeat is single-flight on its own timer (default every 10 s, each
 * renewal under its own deadline), independent of claim renewal: an idle
 * `serve` holds no claim and still has to prove it is alive. Renewals run on
 * the engine's direct lane (`executeRawDirect`, as the claim lease does). On
 * Postgres that lane leaves the ordinary pool only when the dual pool is
 * active (postgres-engine.ts `executeRawDirect`: `connectionManager.ddl()` is
 * taken only when `isDualPoolActive()`), so with a single URL the heartbeat
 * shares the ordinary pool and a starved pool stops it. That is acceptable: the
 * row is a liveness signal, not a progress signal, and a starved owner losing
 * its suppression is the wanted outcome. A failed renewal is logged once per
 * failure streak and never stops the consumer. PGLite admits one process, so
 * the probe answers "no owner" and the heartbeat writes nothing there.
 */
import { randomBytes } from 'node:crypto';
import { readlinkSync } from 'node:fs';
import type { BrainEngine } from '../engine.ts';
import { isProcessAlive, processStartTime, readBootId } from '../pglite-lock.ts';
import { VERSION } from '../../version.ts';
import { hostIdentityPathsFor } from './identity.ts';
import { requireLegacyPart5Sql } from '../legacy-part5-surface.ts';
import { isRustEngineKind, type EngineKind } from '../sql-engine-kind.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { SqlEngine } from './model.ts';

/** Kinds whose process stays resident: they defer to the first live full consumer of their host (`serve` always starts full). */
export const RESIDENT_CONSUMER_KINDS: readonly string[] = ['serve', 'sync', 'jobs', 'autopilot', 'mcp'];
/** A row renewed within this window is live. */
export const CONSUMER_LIVE_MS = 30_000;
/** A row not renewed for this long is lapsed: its process is gone or starved; a waiter promotes itself. */
export const CONSUMER_LAPSED_MS = 60_000;
/** A row lapsed this long is deleted by the next renewal of any consumer on the host. */
export const CONSUMER_PURGE_MS = 90_000;
/** Renewal cadence of a full consumer's heartbeat. */
export const CONSUMER_RENEWAL_MS = 10_000;
/** How long one renewal or probe may take before it is dropped (the consumer's phase deadline). */
export const CONSUMER_DEADLINE_MS = 5_000;

export type ConsumerRowMode = 'probing' | 'full' | 'waiter_only' | 'promoted';
/**
 * Process identity: `{ pid, nonce, pid_ns }`; `kind` names the gbrain command. #6650: `boot_id` (the kernel's
 * boot id) and `start` (the process's kernel start time, `/proc/<pid>/stat` field 22) let another process on the
 * same machine prove this one is dead; null where /proc is unreadable, and `start` is null where /proc does not number
 * processes as this pid namespace does.
 */
export interface ConsumerProcessIdentity { pid: number; nonce: string; pid_ns: string | null; boot_id?: string | null; start?: string | null }
/** The pool numbers a heartbeat row carries; `inflight_oldest_ms` and `completed` (#6383) are absent from rows an older owner wrote. */
export interface ConsumerPool { checked_out: number; max: number; waiters: number; inflight_oldest_ms?: number; completed?: number }
export interface ConsumerRow {
  host_id: string;
  pid: number;
  nonce: string;
  pid_ns: string | null;
  kind: string;
  mode: ConsumerRowMode;
  started_at: string;
  renewed_at: string;
  restart_required: boolean;
  root_barrier_age_ms: number | null;
  pool: ConsumerPool | null;
  host_json_path: string;
  persistence_home: string;
  minted_under: Record<string, unknown> | null;
  version: string;
  /** #6650 (migration v243): the owner's boot id and process start time; null on rows an older consumer wrote. */
  boot_id?: string | null;
  process_start?: string | null;
}
/** A row as `listHostConsumers` returns it: the row plus its liveness, read on the database clock. */
export interface ListedConsumer extends ConsumerRow {
  /** Milliseconds since the last renewal. */
  renewed_age_ms: number;
  /** Milliseconds since the process started its consumer. */
  age_ms: number;
  liveness: 'live' | 'stale' | 'lapsed';
  /** Whether this row belongs to the calling process. */
  self: boolean;
}

let identity: ConsumerProcessIdentity | undefined;
/** This process's identity for stamps and rows: pid, a random per-process nonce, and the pid namespace where readable. */
export function consumerIdentity(): ConsumerProcessIdentity {
  if (identity) return identity;
  let pidNs: string | null = null;
  try { pidNs = readlinkSync('/proc/self/ns/pid'); } catch { pidNs = null; }
  // #6650: a start time is recorded only when /proc numbers processes as this pid namespace does (a nested namespace
  // that inherited its parent's procfs would read another process's stat), so a stamp never carries a wrong one.
  let aligned = false;
  try { aligned = readlinkSync('/proc/self') === String(process.pid); } catch { aligned = false; }
  identity = { pid: process.pid, nonce: randomBytes(8).toString('hex'), pid_ns: pidNs, boot_id: readBootId(), start: aligned ? processStartTime(process.pid) : null };
  return identity;
}
/** Test seam: a fresh identity, so one test process can play several consumers. */
export function resetConsumerIdentityForTest(next?: Partial<ConsumerProcessIdentity>): ConsumerProcessIdentity {
  identity = undefined;
  identity = { ...consumerIdentity(), ...next };
  return identity;
}
/**
 * #6650: whether `owner` (a claim stamp's or a heartbeat row's identity) is provably a dead process: it ran under
 * this machine's boot and pid namespace, it recorded its start time, it is not this process, and its pid is now
 * either gone or held by a process that started at another time (a reused pid). Anything this process cannot
 * check from here (another host or container, an older owner without the markers, a /proc this process cannot
 * read or that numbers another pid namespace's processes) is not provably dead, so the caller keeps its time-based
 * rule for it.
 */
export function consumerProvablyDead(owner: { pid: number; nonce?: string | null; pid_ns?: string | null; boot_id?: string | null; start?: string | null } | null | undefined,
  self: ConsumerProcessIdentity = consumerIdentity()): boolean {
  if (!owner || !owner.boot_id || !owner.pid_ns || !owner.start || !self.boot_id || !self.pid_ns || !self.start) return false;
  if (owner.boot_id !== self.boot_id || owner.pid_ns !== self.pid_ns || sameProcess(owner, self)) return false;
  if (!isProcessAlive(owner.pid)) return true;
  const start = processStartTime(owner.pid);
  return start !== null && start !== owner.start;
}
/** #6650: `consumerProvablyDead` for a heartbeat row, whose start time is stored as `process_start`. */
export function consumerRowProvablyDead(row: Pick<ConsumerRow, 'pid' | 'nonce' | 'pid_ns' | 'boot_id' | 'process_start'>, self: ConsumerProcessIdentity = consumerIdentity()): boolean {
  return consumerProvablyDead({ pid: row.pid, nonce: row.nonce, pid_ns: row.pid_ns, boot_id: row.boot_id, start: row.process_start }, self);
}
/** Whether `owner` (a claim stamp's or a row's identity) is this process: the pid and, when both sides carry one, the nonce. */
export function sameProcess(owner: { pid?: number | null; nonce?: string | null } | null | undefined, self: ConsumerProcessIdentity = consumerIdentity()): boolean {
  if (!owner || owner.pid !== self.pid) return false;
  return owner.nonce == null || owner.nonce === self.nonce;
}

const ROW_COLUMNS = `host_id::text AS host_id,pid,nonce,pid_ns,kind,mode,started_at::text AS started_at,renewed_at::text AS renewed_at,restart_required,root_barrier_age_ms,pool,
  host_json_path,persistence_home,minted_under,version,boot_id,process_start,(EXTRACT(EPOCH FROM (now()-renewed_at))*1000)::bigint::text AS renewed_age_ms,
  (EXTRACT(EPOCH FROM (now()-started_at))*1000)::bigint::text AS age_ms`;
type RawRow = Omit<ConsumerRow, 'pool' | 'minted_under'> & { pool: unknown; minted_under: unknown; renewed_age_ms: string; age_ms: string };

function parseJson(value: unknown): Record<string, unknown> | null {
  if (value == null) return null;
  if (typeof value === 'string') { try { return JSON.parse(value) as Record<string, unknown>; } catch { return null; } }
  return typeof value === 'object' ? value as Record<string, unknown> : null;
}
function listed(row: RawRow, self: ConsumerProcessIdentity): ListedConsumer {
  const renewedAge = Number(row.renewed_age_ms);
  return { ...row, pool: parseJson(row.pool) as ConsumerPool | null, minted_under: parseJson(row.minted_under),
    renewed_age_ms: renewedAge, age_ms: Number(row.age_ms),
    liveness: renewedAge < CONSUMER_LIVE_MS ? 'live' : renewedAge < CONSUMER_LAPSED_MS ? 'stale' : 'lapsed',
    self: row.pid === self.pid && row.nonce === self.nonce };
}

/** Every consumer row of `hostId`, oldest first, with liveness on the database clock. Empty on PGLite. */
export async function listHostConsumers(engine: SqlEngine & Partial<Pick<BrainEngine, 'kind'>>, hostId: string, opts: { signal?: AbortSignal } = {}): Promise<ListedConsumer[]> {
  if (engine.kind === 'pglite') return [];
  const rows = await engine.executeRaw<RawRow>(`SELECT ${ROW_COLUMNS} FROM persistence_consumers WHERE host_id=$1::uuid ORDER BY started_at,pid`, [hostId], { signal: opts.signal });
  const self = consumerIdentity();
  return rows.map(row => listed(row, self));
}

/** A live owner's wedge report: `restart_required`, or a root barrier older than the preparation ceiling (the owner stops suppressing). */
export function consumerWedged(row: Pick<ConsumerRow, 'restart_required' | 'root_barrier_age_ms'>, ceilingMs: number): boolean {
  return row.restart_required || (row.root_barrier_age_ms !== null && row.root_barrier_age_ms >= ceilingMs);
}

/**
 * The first live, full, resident-kind consumer of `hostId` that is not `self`
 * and is not wedged (B1a), or null. Liveness is judged on the database clock
 * (renewed within `CONSUMER_LIVE_MS`), so two hosts' clocks never enter it;
 * #6650: a row this process can prove dead (`consumerProvablyDead`: same boot
 * and pid namespace, pid gone or reused) is skipped at once instead of reading
 * live for the rest of its window, so a killed client's leftover row never
 * outranks the serve started after it. The order stays oldest first, the
 * order `consumer-election.ts` defers in.
 * PGLite admits one process: always null there. A read the database cannot
 * answer rejects; the caller decides whether that means "no owner".
 */
export async function probeLiveFullConsumer(engine: SqlEngine & Partial<Pick<BrainEngine, 'kind'>>, hostId: string, self: ConsumerProcessIdentity = consumerIdentity(),
  opts: { signal?: AbortSignal; ceilingMs?: number } = {}): Promise<ListedConsumer | null> {
  if (engine.kind === 'pglite') return null;
  requireLegacyPart5Sql(engine, 'probeLiveConsumerRows');
  const rows = await engine.executeRaw<RawRow>(`SELECT ${ROW_COLUMNS} FROM persistence_consumers
    WHERE host_id=$1::uuid AND mode IN ('full','promoted') AND kind=ANY($2::text[]) AND NOT (pid=$3::integer AND nonce=$4)
      AND renewed_at > now() - ($5::integer * interval '1 millisecond') AND NOT restart_required
    ORDER BY started_at,pid`, [hostId, [...RESIDENT_CONSUMER_KINDS], self.pid, self.nonce, CONSUMER_LIVE_MS], { signal: opts.signal });
  const ceiling = opts.ceilingMs ?? 600_000;
  const live = rows.map(row => listed(row, self))
    .find(row => !consumerWedged(row, ceiling) && !consumerRowProvablyDead(row, self));
  return live ?? null;
}

export interface ConsumerHeartbeatOpts {
  kind: string;
  mode: ConsumerRowMode | (() => ConsumerRowMode);
  /** The owner's own wedge report and pool numbers, read at each renewal. */
  report: () => { restart_required: boolean; root_barrier_age_ms: number | null; pool?: ConsumerPool | null };
  everyMs?: number;
  deadlineMs?: number;
  identity?: ConsumerProcessIdentity;
  /** Receives each renewal failure (the default logs once per failure streak). */
  onError?: (error: unknown) => void;
  /** The file paths the row carries (default: this process's host.json and persistence home). */
  paths?: { host_json_path: string; persistence_home: string; minted_under: Record<string, unknown> | null };
}
export interface ConsumerHeartbeat {
  /** Renews now (single-flight: a renewal already in flight is awaited instead). Never rejects. */
  renew(): Promise<void>;
  /** The renewal failures so far, for status. */
  readonly failures: number;
  /** Stops renewing, awaits the in-flight renewal, then deletes this process's row (bounded). */
  stop(): Promise<void>;
}

type DirectEngine = SqlEngine & Partial<Pick<BrainEngine, 'kind' | 'executeRawDirect' | 'stampWorktreeHeartbeats'>>;
/**
 * What this binary's consumer can drain: `refresh_barrier_1` (v292) claims writes deferred behind a worktree refresh,
 * `refresh_barrier_import_1` (v294) writes held for an import.
 */
export const CONSUMER_CAPABILITIES = ['refresh_barrier_1', 'refresh_barrier_import_1', 'fast_import_head_1', 'head_pin_1', 'skill_bundle_git_1'] as const;
const RENEW_SQL = `WITH purged AS (
    DELETE FROM persistence_consumers WHERE host_id=$1::uuid AND renewed_at < now() - ($14::integer * interval '1 millisecond') AND NOT (pid=$2::integer AND nonce=$3))
  INSERT INTO persistence_consumers(host_id,pid,nonce,pid_ns,kind,mode,restart_required,root_barrier_age_ms,pool,host_json_path,persistence_home,minted_under,version,boot_id,process_start,segment_reader,capabilities)
  VALUES($1::uuid,$2::integer,$3,$4,$5,$6,$7::boolean,$8::integer,$9::text::jsonb,$10,$11,$12::text::jsonb,$13,$15,$16,true,ARRAY['${CONSUMER_CAPABILITIES.join("','")}']::text[])
  ON CONFLICT (host_id,pid,nonce) DO UPDATE SET renewed_at=now(),mode=EXCLUDED.mode,restart_required=EXCLUDED.restart_required,
    root_barrier_age_ms=EXCLUDED.root_barrier_age_ms,pool=EXCLUDED.pool,version=EXCLUDED.version,segment_reader=EXCLUDED.segment_reader,capabilities=EXCLUDED.capabilities`;

/**
 * Starts this process's heartbeat row for `hostId` and renews it every
 * `everyMs` (default 10 s). The first renewal runs at once. Each renewal is
 * bounded by `deadlineMs`; an overrun is cancelled through its signal and
 * counted as a failure. Inert on PGLite (`stop()` resolves at once). A Rust store keeps no consumer rows
 * (rust/docs/store/persistence.md, "Members with no stored state"), so there renewals write nothing and `stop()` only
 * stamps the host's worktree heartbeats through the typed member.
 */
export function startConsumerHeartbeat(engine: DirectEngine, hostId: string, opts: ConsumerHeartbeatOpts): ConsumerHeartbeat {
  if (engine.kind === 'pglite') return { renew: async () => {}, get failures() { return 0; }, stop: async () => {} };
  if (isRustEngineKind(engine.kind as EngineKind | undefined)) return rustConsumerHeartbeat(engine, hostId);
  requireLegacyPart5Sql(engine, 'renewConsumerRow');
  const self = opts.identity ?? consumerIdentity();
  const paths = opts.paths ?? hostIdentityPathsFor(engine);
  const execute = (sql: string, params: unknown[], signal: AbortSignal) =>
    engine.executeRawDirect ? engine.executeRawDirect(sql, params, { signal }) : engine.executeRaw(sql, params, { signal });
  const everyMs = opts.everyMs ?? CONSUMER_RENEWAL_MS;
  const deadlineMs = opts.deadlineMs ?? CONSUMER_DEADLINE_MS;
  let stopped = false;
  let failures = 0;
  let streak = 0;
  let inFlight: Promise<void> | undefined;
  const report = (error: unknown) => {
    failures++;
    if (opts.onError) { opts.onError(error); return; }
    if (streak++ > 0) return;
    const message = error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 200) : String(error);
    process.stderr.write(`[persistence] phase=consumer_heartbeat reason=renewal_failed message="${message}"; this process keeps consuming; `
      + 'other consumers on this host may stop deferring to it after 60 s; fix: gbrain sources writer status --json; docs: docs/ENGINES.md#persistence-consumer-log\n');
  };
  // The deadline settles the await itself (a round-trip a pooler never completes must not park the heartbeat); a late result is dropped.
  const bounded = <T>(work: Promise<T>, cancel: AbortController, ms: number): Promise<T> => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { cancel.abort(new Error(`consumer heartbeat statement exceeded ${ms} ms`)); reject(cancel.signal.reason); }, ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
  const renewOnce = async (): Promise<void> => {
    const cancel = new AbortController();
    try {
      const status = opts.report();
      const mode = typeof opts.mode === 'function' ? opts.mode() : opts.mode;
      await bounded(execute(RENEW_SQL, [hostId, self.pid, self.nonce, self.pid_ns, opts.kind, mode, status.restart_required, status.root_barrier_age_ms,
        status.pool ? JSON.stringify(status.pool) : null, paths.host_json_path, paths.persistence_home,
        paths.minted_under ? JSON.stringify(paths.minted_under) : null, VERSION, CONSUMER_PURGE_MS, self.boot_id ?? null, self.start ?? null], cancel.signal), cancel, deadlineMs);
      streak = 0;
    } catch (error) {
      if (!stopped) report(error);
    }
  };
  const renew = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (inFlight) return inFlight;
    const attempt = renewOnce().finally(() => { if (inFlight === attempt) inFlight = undefined; });
    inFlight = attempt;
    return attempt;
  };
  const cadence = setInterval(() => { void renew(); }, everyMs);
  cadence.unref?.();
  void renew();
  return {
    renew,
    get failures() { return failures; },
    async stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(cadence);
      await inFlight;
      const cancel = new AbortController();
      requireLegacyPart5Sql(engine, 'deleteConsumerRow');
      try { await bounded(execute('DELETE FROM persistence_consumers WHERE host_id=$1::uuid AND pid=$2::integer AND nonce=$3', [hostId, self.pid, self.nonce], cancel.signal), cancel, 1_000); }
      catch { /* the row lapses on its own; the next renewal on this host purges it */ }
      // GBRA-248: the worktrees this host owns keep the time it stopped, so owner-activity.ts can tell a stopped owner from one long gone.
      // Rows another transaction holds (a transfer) are skipped, in id order, so the stamp neither waits nor deadlocks.
      const stamp = new AbortController();
      try { await bounded(execute(`UPDATE persistence_worktrees SET heartbeat_at=now() WHERE id IN
        (SELECT id FROM persistence_worktrees WHERE owner_host_id=$1::uuid ORDER BY id FOR UPDATE SKIP LOCKED)`, [hostId], stamp.signal), stamp, 1_000); }
      catch { /* best effort: owner activity falls back to receipts and the last renewal */ }
    },
  };
}

/** The Rust heartbeat: no consumer row to renew; stop stamps the host's worktrees (GBRA-248) as the SQL stop does. */
function rustConsumerHeartbeat(engine: DirectEngine, hostId: string): ConsumerHeartbeat {
  let stopped = false;
  return {
    renew: async () => {},
    get failures() { return 0; },
    async stop() {
      if (stopped) return;
      stopped = true;
      try { await engine.stampWorktreeHeartbeats!(hostId, { signal: AbortSignal.timeout(1_000) }); }
      // silent-read-ok: a best-effort write at shutdown, dropped on failure as the SQL stop drops it; nothing reads its result.
      catch (error) {
        // A refusal means the member is not served, which is a defect rather than a lapsed stamp.
        rethrowCapabilityRefusal(error);
        /* best effort: owner activity falls back to receipts and the last renewal */
      }
    },
  };
}
