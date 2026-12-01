/**
 * The serving process's reader of the write capture (capture-hooks.ts) on a Postgres primary: what lets a sampled write run exactly when it is
 * called, with nothing held, deferred or read before it, and still be compared.
 *
 * A ticker on the reader's own connection takes a snapshot of the primary every TICK_MS, with the capture's generation and the capture triggers' catalog
 * rows. A sampled write takes the latest finished tick as its mark (L) when it is called, before it sends anything. After it commits, one job, in a
 * REPEATABLE READ snapshot (S) of the reader, finds the write's transaction (W) among the capture's images, reads the before picture as S with W's
 * changes taken back (capture-hooks.ts `capturedFrom`), reads the after picture as S, and marks the sample `moved` when any other transaction that L
 * did not see changed a row the comparison reads. Jobs run one at a time, off the request path; none ever fails or delays a write.
 */
import type { BrainEngine } from '../core/engine.ts';
import { digestQuery } from '../core/persistence/graduation-digest.ts';
import { isTemporalLinkType } from '../core/link-validity.ts';
import { CAPTURE_GAPS, CAPTURE_IMAGES, CAPTURE_LOST, CAPTURE_MARKED_SQL, CAPTURE_STATE, CAPTURE_TRIGGERS, CAPTURED_RELATIONS, CAPTURE_FUNCTION, captureUncoveredSql, renewCaptureMarker } from './capture-hooks.ts';
import { CAPTURE_BUDGET_BYTES, encodeArgs, encodeValue } from './codec.ts';
import { shadowAdapterVersion } from './adapter-identity.ts';
import { addLinkEnds, MAX_PRE_PAGES, movedOutsideFootprint, namesNoTransaction, pageRefs, pageSet, readBack, temporalLinkWrite, WRITE_SAMPLE_FORMAT, type PageRef, type PreImage, type WriteEvent } from './write-compare.ts';
import type * as WriteCapture from './write-capture.ts';

/** How often the ticker takes a snapshot: a write's mark is at most this old plus one tick's round trip (four snapshot reads a second). */
export const TICK_MS = 250;
/** How often the ticker runs while there is no capture (never installed, or stopped while this process runs): a mark then only says "no capture". */
const IDLE_TICK_MS = 5_000;
/** Ticks that fail (the reader cannot connect yet) are retried this soon, this many times in a row, before start() stops waiting and the ticker falls back to TICK_MS. */
const RETRY_MS = 20;
const FAST_RETRIES = 5;
/** A mark older than this (the reader's connection is stuck or gone) bounds nothing: the sample is `capture_unbounded`. */
const MARK_MAX_AGE_MS = 10_000;
/** Most jobs waiting, and most bytes of arguments they hold: past either, a sample is `capture_queue_full`. */
const QUEUE_SAMPLES = 256;
const QUEUE_BYTES = 64 * 1024 * 1024;
/** A job not done this long after it was queued is `capture_deadline` (its statements are bounded by STATEMENT_MS each). */
const JOB_DEADLINE_MS = 60_000;
const STATEMENT_MS = 2_000;
/** Images and gaps older than this are deleted, by the ticker once a minute whether or not any sample is compared: a sample whose window is older is `capture_expired`. */
const KEEP_MINUTES = 10;
const PURGE_EVERY_MS = 60_000;
/** Rows one purge statement deletes at most, and how long one purge runs before it lets jobs go first: a backlog is trimmed a batch at a time, never by one statement that a timeout rolls back whole. */
const PURGE_BATCH = 2_000;
const PURGE_RUN_MS = STATEMENT_MS * 5;
/** How often at most the ticker starts a new generation when the triggers work but the generation's marker is gone (a crash emptied the UNLOGGED image table). */
const RENEW_EVERY_MS = 30_000;
/** How many of this process's own proven write transactions the reader remembers (`known`). */
const KNOWN_KEPT = 4_096;

/** One tick: the primary's snapshot, the capture's generation (null: no capture there) and the capture triggers as the catalog has them. */
export interface CaptureMark {
  snap: string; generation: string | null; trig: string; intact: boolean; at: number; /** Writer roles with no way to record a capture gap (capture-hooks.ts captureUncoveredSql). */ uncovered: number;
  /** The lost-capture sequence (CAPTURE_LOST) as `last_value:is_called`, and the xmax of the tick that first saw its latest value: a transaction that lost a capture before the mark may still be open at it. */
  lost: string; lostXmax: string | null;
}

/** One sampled write, as the sampler hands it to a job. */
export interface CapturedWrite {
  op: string;
  /** The shadow's own decoded copy of the arguments, and their encoding as the sample sends them. */
  seen: unknown[];
  encoded: unknown[];
  /** What the primary call returned (write-capture.ts `keep`). */
  kept: { said: { affected?: number; returned?: unknown }; revision?: unknown };
  /** Calls after the write that the replay runs too (WriteEvent.then). */
  then?: unknown[][];
  /** Why it is not compared, when the sampler already knows (judge, unknown_option). It still helps find the transaction. */
  bad?: string;
}
export interface CaptureJob {
  mark: CaptureMark;
  /** When the call (or the transaction) was made, and when it was done (performance.now()). */
  startedAt: number;
  doneAt: number;
  inTransaction: boolean;
  items: CapturedWrite[];
  /** Bytes of arguments the job holds (the queue's bound). */
  bytes: number;
}
/** The write-capture helpers a job reads with (passed in, so this module does not import write-capture.ts at run time). */
export interface CaptureReads {
  readPreimage: typeof WriteCapture.readPreimage;
  readStateColumns: typeof WriteCapture.readStateColumns;
  readLinksAmong: typeof WriteCapture.readLinksAmong;
  reasonOf: (error: unknown) => string;
}
/** One event for `job.items[index]`. */
export type Emit = (event: WriteEvent, index: number) => void;

export interface CaptureReader {
  /** Starts the ticker if it is not running, and waits for a tick that began after this call (or its failure): the mark then sees the capture as it is now. */
  start(): Promise<void>;
  /** The latest finished tick, or undefined when there is none recent enough. */
  mark(): CaptureMark | undefined;
  /** Queues the job; `emit` gets one event per item, never throws, and the returned promise never rejects. */
  run(job: CaptureJob, reads: CaptureReads, emit: Emit): Promise<void>;
  close(): Promise<void>;
  /**
   * The driver pool of the reader's own connection while the reader is open and connected, else null. Its `backend_pids`
   * are the pids the server sent each socket at startup, so the seal can leave this connection out by pid (seal.ts `poolPids`).
   */
  pool(): { backend_pids?: unknown } | null;
}

const readers = new WeakMap<BrainEngine, CaptureReader>();
/** Each open reader and its primary, so closing every reader also forgets it: a later captureReader() makes a live one. */
const open = new Map<CaptureReader, BrainEngine>();

/** The capture reader of `primary`, made on first use and shared by every sampler of it. */
export function captureReader(primary: BrainEngine): CaptureReader {
  let reader = readers.get(primary);
  if (!reader) { reader = newReader(primary); readers.set(primary, reader); open.set(reader, primary); }
  return reader;
}
/**
 * The driver pool of `primary`'s live capture reader, or null: only the reader this process registered for `primary` and has
 * not closed. Another pool that carries the same connection name is never returned, so the seal does not trust it.
 */
export function captureReaderPool(primary: BrainEngine): { backend_pids?: unknown } | null {
  const reader = readers.get(primary);
  return reader && open.has(reader) ? reader.pool() : null;
}
/** Closes `primary`'s reader (its ticker and connection), if it has one. */
export async function closeCaptureReader(primary: BrainEngine): Promise<void> {
  const reader = readers.get(primary);
  if (!reader) return;
  readers.delete(primary); open.delete(reader);
  await reader.close().catch(() => undefined);
}
/** Closes every reader of this process (tests). */
export async function closeCaptureReaders(): Promise<void> {
  const all = [...open]; open.clear();
  for (const [, primary] of all) readers.delete(primary);
  await Promise.all(all.map(([r]) => r.close().catch(() => undefined)));
}

const TRIGGER_NAMES = Object.values(CAPTURE_TRIGGERS);
/** The capture triggers as one string: relation, trigger, the catalog row's xmin (a disable and enable between two reads changes it) and its enabled state. */
const TRIGGERS_SQL = `(SELECT coalesce(string_agg(c.relname::text || '.' || t.tgname::text || ':' || t.xmin::text || ':' || t.tgenabled::text, ',' ORDER BY c.relname, t.tgname), '')
  FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace ns ON ns.oid = c.relnamespace JOIN pg_proc p ON p.oid = t.tgfoid
  WHERE ns.nspname = current_schema() AND t.tgname = ANY($1::text[]) AND NOT t.tgisinternal AND p.proname = '${CAPTURE_FUNCTION}')`;
const LOST_SQL = `(SELECT last_value::text || ':' || is_called::text FROM ${CAPTURE_LOST})`;
const TICK_SQL = `/* shadow capture tick */ SELECT pg_current_snapshot()::text AS snap, (SELECT generation::text FROM ${CAPTURE_STATE}) AS generation, ${TRIGGERS_SQL} AS trig,
  (SELECT count(*)::int FROM unnest($2::text[]) r WHERE to_regclass(format('%I.%I', current_schema(), r)) IS NOT NULL) AS present,
  ${CAPTURE_MARKED_SQL} AS marked, ${captureUncoveredSql('$2::text[]')} AS uncovered, ${LOST_SQL} AS lost`;
/** A new xid, above every xid assigned before it (a snapshot's xmax is not: a running xid above the last completed one is left out of it). One per change of the loss count. */
const LOST_BOUND_SQL = `/* shadow capture loss bound */ SELECT pg_current_xact_id()::text AS xmax`;
const BARE_TICK_SQL = `/* shadow capture tick */ SELECT pg_current_snapshot()::text AS snap`;

const SEP = '\u001f';
const sleep = (ms: number): Promise<void> => new Promise((resolve) => { const t = setTimeout(resolve, ms); (t as { unref?: () => void }).unref?.(); });
const isIntact = (trig: string, present: number): boolean => {
  const parts = trig ? trig.split(',') : [];
  return present > 0 && parts.length === 4 * present && parts.every((p) => p.endsWith(':A'));
};

function newReader(primary: BrainEngine): CaptureReader {
  let engine: Promise<BrainEngine> | null = null;
  /** The opened engine while the reader is open, read synchronously by pool(). */
  let connected: BrainEngine | null = null;
  let closed = false;
  let latest: CaptureMark | undefined;
  let lostSeen: string | undefined; let lostXmax: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  /** Calls waiting for the next tick that begins after them. */
  let waiting: Array<() => void> = [];
  let chain: Promise<void> = Promise.resolve();
  /** Ends the running job as if its deadline had passed (close() calls it). */
  let cancel: (() => void) | undefined;
  let queued = 0; let queuedBytes = 0;
  let purgedAt = -Infinity; // the first tick purges: performance.now() starts near 0 in a fresh process
  let renewedAt = -Infinity;
  /** This process's own proven write transactions and when their call was done: a later call's transaction saw them committed. */
  const known: Array<{ xid: string; doneAt: number }> = [];
  /** Ticks failed in a row: start()'s callers wait through the first FAST_RETRIES of them. */
  let failures = 0;

  const connect = (): Promise<BrainEngine> => {
    if (closed) return Promise.reject(new Error('capture reader is closed'));
    engine ??= (async () => {
      const url = (primary as { connectedDatabaseUrl?: string }).connectedDatabaseUrl;
      if (!url) throw new Error('the primary is not connected yet'); // never fall back to an ambient database URL
      const { PostgresEngine } = await import('../core/postgres-engine.ts');
      const own = new PostgresEngine();
      await own.connect({ engine: 'postgres', database_url: url, poolSize: 1 })
        .catch(async (error) => { await own.disconnect().catch(() => undefined); throw error; }); // a half-opened pool must not outlive the attempt
      if (!closed) connected = own; // one that opens after close() is closed there, never offered to the seal
      return own;
    })();
    engine.catch(() => { engine = null; });
    return engine;
  };

  const tick = async (): Promise<void> => {
    const own = await connect();
    try {
      const [row] = await own.executeRaw<{ snap: string; generation: string | null; trig: string; present: number; marked: boolean; uncovered: number; lost: string }>(TICK_SQL, [TRIGGER_NAMES, [...CAPTURED_RELATIONS]]);
      // A new value (or, at the first tick, any bump at all) may come from a transaction still open: windows whose mark that transaction could be open at are broken.
      if (row!.lost !== lostSeen) {
        // The bound is an xid taken after the sequence was read, never the tick snapshot's xmax: a transaction that took its xid after that snapshot (or
        // above the last completed xid) and recorded its loss before the read would sit at or above that xmax, and a window marked while it is open would compare.
        if (lostSeen !== undefined || row!.lost.endsWith(':true')) lostXmax = (await own.executeRaw<{ xmax: string }>(LOST_BOUND_SQL))[0]!.xmax;
        lostSeen = row!.lost;
      }
      latest = { snap: row!.snap, generation: row!.generation ?? null, trig: row!.trig ?? '', intact: isIntact(row!.trig ?? '', Number(row!.present)), at: performance.now(), uncovered: Number(row!.uncovered ?? 0), lost: row!.lost, lostXmax };
      housekeep(own, latest, row!.marked === true);
      // capability-refusal-ok: the reader's own engine is always the Postgres primary, which raises no engine capability refusal
    } catch { // silent-read-ok: the reader engine is the Postgres primary (no Rust refusal); the fallback mark has no generation, so a sample in it is uncomparable, never a quiet pass
      // No capture tables (never installed, or being dropped): a mark with no generation, so a sample in it is capture_unavailable.
      const [row] = await own.executeRaw<{ snap: string }>(BARE_TICK_SQL);
      latest = { snap: row!.snap, generation: null, trig: '', intact: false, at: performance.now(), uncovered: 0, lost: '', lostXmax: null };
    }
  };
  /** One tick for the callers waiting when it began. A tick that fails keeps them waiting for the next one, FAST_RETRIES times in a row (close() wakes them all). */
  const once = (): Promise<void> => {
    const woken = waiting; waiting = [];
    const wake = (): void => { for (const w of woken) w(); };
    return tick().then(() => { failures = 0; wake(); }, () => {
      if (++failures <= FAST_RETRIES && !closed) waiting = [...woken, ...waiting]; else wake();
    });
  };
  const loop = (): void => {
    if (closed) return;
    const delay = failures > 0 && failures <= FAST_RETRIES ? RETRY_MS : latest && latest.generation === null ? IDLE_TICK_MS : TICK_MS;
    timer = setTimeout(() => { void once().finally(loop); }, delay);
    (timer as { unref?: () => void }).unref?.();
  };

  /**
   * Upkeep the ticker queues behind the jobs (one at a time on the reader's connection), never on a write's path: the purge once a minute while a capture
   * is there, and a new generation when its triggers all work but its marker is gone (a crash emptied the UNLOGGED image table: every window of the old
   * generation is capture_off, and without a new one every later window would be too).
   */
  const housekeep = (own: BrainEngine, m: CaptureMark, isMarked: boolean): void => {
    if (closed || m.generation === null) return;
    const now = performance.now();
    if (now - purgedAt >= PURGE_EVERY_MS) { purgedAt = now; chain = chain.then(() => purge(own)).catch(() => undefined); }
    if (!isMarked && m.intact && now - renewedAt >= RENEW_EVERY_MS) {
      renewedAt = now;
      chain = chain.then(() => renewCaptureMarker(own)).then(() => undefined, () => undefined); // silent-read-ok: a renewal that fails is tried again RENEW_EVERY_MS later; until then windows stay capture_off
    }
  };
  /**
   * Deletes images and gaps older than KEEP_MINUTES that every snapshot now sees, oldest first in batches of PURGE_BATCH, each its own transaction, and
   * raises the floor to the newest deleted transaction: a window older than that is capture_expired. A run that leaves a full batch behind runs again
   * at the next tick, after the jobs queued meanwhile.
   */
  const purge = async (own: BrainEngine): Promise<void> => {
    const until = performance.now() + PURGE_RUN_MS;
    for (const table of [CAPTURE_IMAGES, CAPTURE_GAPS]) {
      for (let more = true; more && !closed;) {
        if (performance.now() > until) { purgedAt = -Infinity; return; }
        more = await own.transaction(async (tx) => {
          await tx.executeRaw(`SET LOCAL statement_timeout = ${STATEMENT_MS * 5}`);
          const [r] = await tx.executeRaw<{ n: number }>(`/* shadow capture purge */ WITH d AS (DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM ${table}
            WHERE at < now() - interval '${KEEP_MINUTES} minutes' AND xid < pg_snapshot_xmin(pg_current_snapshot())${table === CAPTURE_IMAGES ? ` AND op <> 'M'` : ''} ORDER BY xid LIMIT ${PURGE_BATCH}) RETURNING xid),
            top AS (SELECT xid FROM d ORDER BY xid DESC LIMIT 1),
            u AS (UPDATE ${CAPTURE_STATE} s SET floor_xid = top.xid FROM top WHERE s.floor_xid IS NULL OR s.floor_xid < top.xid)
            SELECT count(*)::int AS n FROM d`);
          return Number(r?.n ?? 0) >= PURGE_BATCH;
          // capability-refusal-ok: the purge runs on the reader's own Postgres pool, which raises no engine capability refusal
        }).catch(() => false); // silent-read-ok: a purge that fails leaves the rows for the next one; it decides no sample
      }
    }
  };

  const remember = (xid: string, doneAt: number): void => {
    known.push({ xid, doneAt });
    if (known.length > KNOWN_KEPT) known.splice(0, known.length - KNOWN_KEPT);
  };

  return {
    start() {
      if (closed) return Promise.resolve();
      const next = new Promise<void>((resolve) => { waiting.push(resolve); });
      if (!started) { started = true; void once().finally(loop); }
      return next;
    },
    mark() {
      const m = latest;
      return m && performance.now() - m.at <= MARK_MAX_AGE_MS ? m : undefined;
    },
    run(job, reads, emit) {
      const all = (reason: string): void => { job.items.forEach((item, i) => emit({ t: 'write', op: item.op, outcome: 'uncomparable', reason }, i)); };
      if (closed) { all('capture_unbounded'); return Promise.resolve(); }
      if (queued >= QUEUE_SAMPLES || queuedBytes + job.bytes > QUEUE_BYTES) { all('capture_queue_full'); return Promise.resolve(); }
      queued++; queuedBytes += job.bytes;
      const queuedAt = performance.now();
      const done = chain.then(async () => {
        try {
          if (closed) { all('capture_unbounded'); return; } // closed while it waited: no connection will read its window
          if (performance.now() - queuedAt > JOB_DEADLINE_MS) { all('capture_deadline'); return; }
          const own = await connect();
          const before = known.filter((k) => k.doneAt < job.startedAt).map((k) => k.xid);
          let events: WriteEvent[] = [];
          let w: string | undefined;
          let late = false;
          const work = own.transaction(async (tx) => {
            // Past the deadline no further statement is sent: the transaction ends within one statement's bound (STATEMENT_MS), and the job's slot is held that long at most.
            const gated = untilLate(tx, () => late);
            const q = digestQuery(gated);
            await q('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'); // the first statement: S is taken at the first read after it
            await q(`SET LOCAL statement_timeout = ${STATEMENT_MS}`);
            const out = await compareJob(gated, job, before, reads);
            events = out.events; w = out.w;
          }, { readOnly: true });
          const deadline = new Promise<void>((resolve) => {
            const t = setTimeout(() => { late = true; resolve(); }, Math.max(1, JOB_DEADLINE_MS - (performance.now() - queuedAt))); (t as { unref?: () => void }).unref?.();
            cancel = () => { clearTimeout(t); late = true; resolve(); };
            void work.finally(() => clearTimeout(t)).catch(() => undefined);
          });
          await Promise.race([work, deadline]);
          // A late job waits at most one statement's bound for its transaction: one stuck on a connection that never comes (a blocked tick holds it) is left to close()'s disconnect.
          if (late) { all('capture_deadline'); await Promise.race([work.catch(() => undefined), sleep(STATEMENT_MS)]); return; } // silent-read-ok: the late job's own failure decides nothing more; its items are booked capture_deadline
          if (w) remember(w, job.doneAt);
          events.forEach((e, i) => emit(e, i)); // one event per item, in item order
        } catch (error) {
          all((error as { code?: unknown } | null)?.code === '57014' ? 'capture_deadline' : 'readback_failed');
        } finally { cancel = undefined; queued--; queuedBytes -= job.bytes; }
      }).catch(() => undefined);
      chain = done;
      return done;
    },
    pool() { return closed || !connected ? null : ((connected as unknown as { sql?: { backend_pids?: unknown } }).sql ?? null); },
    async close() {
      closed = true;
      connected = null;
      if (timer) clearTimeout(timer);
      for (const wake of waiting.splice(0)) wake();
      // The running job ends as late, the waiting ones are booked capture_unbounded, and the wait is bounded: the disconnect then ends a tick or job stuck on the one connection.
      cancel?.();
      await Promise.race([chain.catch(() => undefined), sleep(STATEMENT_MS * 2)]);
      // A connection still being opened is waited for one statement's bound at most; one that opens later is closed when it does.
      const own = engine; engine = null;
      if (own) {
        const e = await Promise.race([own.catch(() => null), sleep(STATEMENT_MS).then(() => undefined)]);
        if (e === undefined) void own.then((x) => x.disconnect()).catch(() => undefined);
        else await e?.disconnect().catch(() => undefined);
      }
    },
  };
}

type Q = <T>(sql: string, params?: unknown[]) => Promise<T[]>;
/** `tx` whose executeRaw refuses (57014, as a statement timeout) once `late()` is true. */
export function untilLate(tx: BrainEngine, late: () => boolean): BrainEngine {
  const executeRaw = ((sql: string, params?: unknown[]) => (late() ? Promise.reject(Object.assign(new Error('capture job deadline'), { code: '57014' })) : tx.executeRaw(sql, params as never))) as BrainEngine['executeRaw'];
  return new Proxy(tx, { get: (t, k) => (k === 'executeRaw' ? executeRaw : Reflect.get(t, k, t)) });
}
const uncomparable = (op: string, reason: string): WriteEvent => ({ t: 'write', op, outcome: 'uncomparable', reason });
const pageAlt = (r: PageRef): string => `${r.source}${SEP}${r.slug}`;
/** A write that returns nothing to name its transaction by (write-compare.ts `namesNoTransaction`). */
const VOID_OF_PROOF = (item: CapturedWrite): boolean => namesNoTransaction(item.op, item.kept.said);

/**
 * Why nothing in the job's window can be compared, or null: the capture must have been on, unchanged, from the mark to S (the same generation, its marker
 * row there, the same trigger rows, all enabled ALWAYS), every writer role able to record a gap, its images kept that far back, and no capture of a later transaction failed.
 */
async function windowBroken(q: Q, mark: CaptureMark, before: string[]): Promise<string | null> {
  if (mark.generation === null) return 'capture_unavailable';
  let row: { generation: string; floor_ok: boolean; marked: boolean; gap: boolean; trig: string; uncovered: number; lost: string; lost_open: boolean } | undefined;
  try {
    [row] = await q(`/* shadow capture state */ SELECT s.generation::text AS generation, (s.floor_xid IS NULL OR s.floor_xid < pg_snapshot_xmin($1::text::pg_snapshot)) AS floor_ok,
      EXISTS (SELECT 1 FROM ${CAPTURE_IMAGES} i WHERE i.op = 'M' AND i.xid = s.generation) AS marked,
      EXISTS (SELECT 1 FROM ${CAPTURE_GAPS} g WHERE g.xid >= pg_snapshot_xmin($1::text::pg_snapshot) AND NOT pg_visible_in_snapshot(g.xid, $1::text::pg_snapshot) AND NOT (g.xid::text = ANY($3::text[]))) AS gap,
      ${TRIGGERS_SQL.replace('$1::text[]', '$2::text[]')} AS trig, ${captureUncoveredSql('$4::text[]')} AS uncovered,
      ${LOST_SQL} AS lost, coalesce(pg_snapshot_xmin($1::text::pg_snapshot) < $5::text::xid8, false) AS lost_open
      FROM ${CAPTURE_STATE} s`, [mark.snap, TRIGGER_NAMES, before, [...CAPTURED_RELATIONS], mark.lostXmax]);
  } catch { return 'capture_off'; } // the tables are gone: stopped (or stopped and started again) since the mark
  if (!row || row.generation !== mark.generation || !row.marked || !mark.intact || row.trig !== mark.trig) return 'capture_off';
  // A role that can write the brain but cannot record a gap: its capture may have failed with only a WARNING, so no window can be compared.
  if (mark.uncovered > 0 || Number(row.uncovered) > 0) return 'capture_uncovered';
  if (!row.floor_ok) return 'capture_expired';
  // A capture lost with only a WARNING after the mark, or before it in a transaction that may still have been open at it.
  if (row.gap || row.lost !== mark.lost || row.lost_open) return 'capture_gap';
  return null;
}

/**
 * The transactions that may be this write's: for a putPage the one whose image of the page carries the revision it returned; for an addLink the ones that
 * wrote its one row (the links image of exactly its from, to and origin page, an upsert's new row or an update's old and new); for a write that counts
 * rows, any later one that changed its pages or their links.
 */
export async function candidates(q: Q, mark: CaptureMark, item: CapturedWrite, targets: PageRef[], before: string[]): Promise<string[]> {
  const later = `i.xid >= pg_snapshot_xmin($1::text::pg_snapshot) AND NOT pg_visible_in_snapshot(i.xid, $1::text::pg_snapshot) AND NOT (i.xid::text = ANY($2::text[]))`;
  if (item.op === 'putPage') {
    if (typeof item.kept.revision !== 'string') return [];
    return (await q<{ xid: string }>(`/* shadow capture owner */ SELECT DISTINCT i.xid::text AS xid FROM ${CAPTURE_IMAGES} i WHERE ${later}
      AND i.rel = 'pages' AND i.op IN ('I', 'U') AND i.alt && $3::text[] AND i.n->>'knowledge_revision' = $4 LIMIT 2`, [mark.snap, before, targets.slice(0, 1).map(pageAlt), item.kept.revision])).map((r) => r.xid);
  }
  if (item.op === 'addLink') {
    // The ends as the upsert looked them up (exact slug, the named source or 'default'), never the lower-cased refs: a slug that is not lower case names no proof.
    const ends = addLinkEnds(item.seen);
    if (!ends[0] || !ends[1] || ends.some((r) => r !== null && r.slug !== r.slug.toLowerCase())) return [];
    const idOf = async (r: PageRef | null): Promise<string | null> => (r ? (await q<{ id: string }>(`/* shadow capture ids */ SELECT id::text AS id FROM pages WHERE source_id = $1 AND slug = $2`, [r.source, r.slug]))[0]?.id ?? null : null);
    const [from, to, origin] = [await idOf(ends[0]), await idOf(ends[1]), await idOf(ends[2])];
    if (!from || !to) return [];
    const row = origin ? [from, to, origin] : [from, to]; // capture-hooks.ts: a links image's alt is its from, to and origin page ids, nulls left out
    return (await q<{ xid: string }>(`/* shadow capture owner */ SELECT DISTINCT i.xid::text AS xid FROM ${CAPTURE_IMAGES} i WHERE ${later}
      AND i.rel = 'links' AND i.op IN ('I', 'U') AND (i.alt = $3::text[] OR i.alt = $3::text[] || $3::text[]) LIMIT 2`, [mark.snap, before, row])).map((r) => r.xid);
  }
  const ids = await targetIds(q, targets);
  return (await q<{ xid: string }>(`/* shadow capture owner */ SELECT DISTINCT i.xid::text AS xid FROM ${CAPTURE_IMAGES} i WHERE ${later} AND i.op IN ('I', 'U', 'D')
    AND ((i.rel = 'pages' AND i.alt && $3::text[]) OR (i.rel = 'links' AND i.alt && $4::text[])) LIMIT 2`, [mark.snap, before, targets.map(pageAlt), ids])).map((r) => r.xid);
}

async function targetIds(q: Q, targets: PageRef[]): Promise<string[]> {
  if (!targets.length) return [];
  return (await q<{ id: string }>(`/* shadow capture ids */ SELECT id::text AS id FROM pages WHERE (source_id::text, slug::text) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
    [targets.map((t) => t.source), targets.map((t) => t.slug)])).map((r) => r.id);
}

/** Whether a transaction the mark did not see, other than W and the process's own earlier ones, changed a row the comparison of `pre` reads (or a table was truncated, or a capture budget ran out). */
async function movedByOthers(q: Q, mark: CaptureMark, w: string, before: string[], targets: PageRef[], pre: PreImage): Promise<boolean> {
  const ids = [...new Set([...pre.pages.map((p) => p.id).filter((v): v is string => !!v), ...await targetIds(q, targets)])];
  const refs = [...targets, ...pre.pages.map((p) => ({ source: p.source_id ?? 'default', slug: p.slug ?? '' }))];
  const sources = [...new Set(refs.map((r) => r.source))];
  const [row] = await q<{ moved: boolean }>(`/* shadow capture moved */ SELECT EXISTS (SELECT 1 FROM ${CAPTURE_IMAGES} i
    WHERE i.xid >= pg_snapshot_xmin($1::text::pg_snapshot) AND NOT pg_visible_in_snapshot(i.xid, $1::text::pg_snapshot) AND i.xid <> $2::text::xid8 AND NOT (i.xid::text = ANY($3::text[])) AND i.op <> 'M'
    AND (i.op IN ('T', 'C') OR (i.rel = 'pages' AND (i.key = ANY($4::text[]) OR i.alt && $5::text[])) OR (i.rel = 'links' AND i.alt && $4::text[])
      OR (i.rel = 'sources' AND i.key = ANY($6::text[])) OR (i.rel = 'page_projection_jobs' AND i.alt && $7::text[])
      OR (i.rel IN ('fact_withdrawals', 'fact_purges') AND i.key = ANY($6::text[])))) AS moved`,
  [mark.snap, w, before, ids, refs.map(pageAlt), sources, [...new Set(refs.map((r) => r.slug))]]);
  return row?.moved === true;
}

/** The job, in S: the events to send, and W when it was found. */
async function compareJob(tx: BrainEngine, job: CaptureJob, before: string[], reads: CaptureReads): Promise<{ events: WriteEvent[]; w?: string }> {
  const q: Q = (sql, params) => tx.executeRaw(sql, params as never);
  const broken = await windowBroken(q, job.mark, before);
  if (broken) return { events: job.items.map((i) => uncomparable(i.op, i.bad ?? broken)) }; // the item's own reason (a rollback, bad args) is the truer one
  // Which transaction is the write's. Only a putPage (by the revision it returned) or a write that counts rows can say; in a transaction every write is the same one.
  const proofs: Array<string[] | undefined> = [];
  for (const item of job.items) {
    if (item.op !== 'putPage' && item.kept.said.affected === 0) { proofs.push(undefined); continue; }
    if (VOID_OF_PROOF(item)) { proofs.push(undefined); continue; }
    let targets: PageRef[] = [];
    try { targets = pageRefs(item.op, item.seen); } catch { /* unresolved: no proof */ }
    proofs.push(targets.length ? await candidates(q, job.mark, item, targets, before) : []);
  }
  const single = new Set(proofs.filter((p): p is string[] => !!p && p.length === 1).map((p) => p[0]!));
  const w = single.size === 1 ? [...single][0]! : undefined;
  const why = (item: CapturedWrite, i: number): string | null => {
    if (item.op !== 'putPage' && item.kept.said.affected === 0) return 'zero_effect';
    if (single.size > 1) return 'capture_ambiguous';
    const own = proofs[i];
    if (!w) return own === undefined ? 'capture_unowned' : own.length > 1 ? 'capture_ambiguous' : 'capture_missing';
    if (own && own.length && !own.includes(w)) return 'capture_ambiguous';
    if (!job.inTransaction && own === undefined) return 'capture_unowned';
    return null;
  };
  let wHas: { gap: boolean; fact: boolean } = { gap: false, fact: false };
  if (w) {
    const [r] = await q<{ gap: boolean; fact: boolean }>(`/* shadow capture own */ SELECT coalesce(bool_or(op = 'C'), false) AS gap, coalesce(bool_or(rel IN ('fact_withdrawals', 'fact_purges')), false) AS fact
      FROM ${CAPTURE_IMAGES} WHERE xid = $1::text::xid8`, [w]);
    wHas = r ?? wHas;
  }
  const events: WriteEvent[] = [];
  for (const [i, item] of job.items.entries()) {
    const reason = item.bad ?? why(item, i) ?? (wHas.gap ? 'capture_gap' : wHas.fact ? 'fact_overlay' : null);
    if (reason) {
      // A missing proof with a budget marker after the mark: the write's own captures may have been cut off.
      if (reason === 'capture_missing' && await budgetCut(q, job.mark, before)) events.push(uncomparable(item.op, 'capture_gap'));
      else events.push(uncomparable(item.op, reason));
      continue;
    }
    events.push(await compareOne(tx, q, job, item, w!, before, reads));
  }
  return { events, w };
}

async function budgetCut(q: Q, mark: CaptureMark, before: string[]): Promise<boolean> {
  const [r] = await q<{ cut: boolean }>(`SELECT EXISTS (SELECT 1 FROM ${CAPTURE_IMAGES} i WHERE i.op = 'C' AND i.xid >= pg_snapshot_xmin($1::text::pg_snapshot)
    AND NOT pg_visible_in_snapshot(i.xid, $1::text::pg_snapshot) AND NOT (i.xid::text = ANY($2::text[]))) AS cut`, [mark.snap, before]);
  return r?.cut === true;
}

/**
 * Whether W changed a links row with an end that is neither a copied page nor one W wrote under the write's own slugs (a links image's alt is its page ids).
 * A derived-link rewrite that deletes such rows and inserts the same ones again (every column but `id` and `created_at`, as S has them) changed nothing.
 */
async function linksBeyond(q: Q, w: string, targets: PageRef[], pre: PreImage): Promise<boolean> {
  const copied = pre.pages.map((p) => p.id).filter((id) => id != null).map(String);
  const [r] = await q<{ beyond: boolean }>(`/* shadow capture links beyond */ WITH mine AS (SELECT l.op, l.key, l.old FROM ${CAPTURE_IMAGES} l
      WHERE l.xid = $1::text::xid8 AND l.rel = 'links' AND EXISTS (SELECT 1 FROM unnest(l.alt) a(id) WHERE NOT (a.id = ANY($2::text[]))
        AND NOT EXISTS (SELECT 1 FROM ${CAPTURE_IMAGES} p WHERE p.xid = $1::text::xid8 AND p.rel = 'pages' AND p.alt && $3::text[] AND p.key = a.id))),
    gone AS (SELECT (old - 'id' - 'created_at')::text AS r FROM mine WHERE op = 'D'),
    came AS (SELECT (to_jsonb(k) - 'id' - 'created_at')::text AS r FROM mine m JOIN links k ON k.id::text = m.key WHERE m.op = 'I')
    SELECT EXISTS (SELECT 1 FROM mine WHERE op NOT IN ('I', 'D')) OR (SELECT count(*) FROM mine WHERE op = 'I') <> (SELECT count(*) FROM came)
      OR (SELECT array_agg(r ORDER BY r) FROM gone) IS DISTINCT FROM (SELECT array_agg(r ORDER BY r) FROM came) AS beyond`, [w, copied, targets.map(pageAlt)]);
  return r?.beyond !== false;
}

/** One proven write: its before picture (S without W), the moved checks, its after picture (S). */
async function compareOne(tx: BrainEngine, q: Q, job: CaptureJob, item: CapturedWrite, w: string, before: string[], reads: CaptureReads): Promise<WriteEvent> {
  const { op, seen } = item;
  let targets: PageRef[]; let pre: PreImage;
  try {
    targets = pageRefs(op, seen);
    if (!targets.length) return uncomparable(op, 'target_unresolved');
    if (targets.length > MAX_PRE_PAGES) return uncomparable(op, 'preimage_too_large');
    pre = await reads.readPreimage(tx, op, targets, undefined, tx, new Set(), false, undefined, w);
    if (temporalLinkWrite(op, seen, targets, pre, isTemporalLinkType)) return uncomparable(op, 'temporal_state');
  } catch (error) { return uncomparable(op, reads.reasonOf(error)); }
  // The replay runs the page write alone and the read-back reads only the links among the copied pages: a link W writes, changes or removes with an end
  // outside them (a derived link to another page) is never compared, so an engine that dropped it would still pass. Uncomparable, never a quiet pass.
  if (op === 'putPage' && await linksBeyond(q, w, targets, pre)) return uncomparable(op, 'in_transaction_other_write');
  let moved = await movedByOthers(q, job.mark, w, before, targets, pre);
  // W's own changes to rows outside the write's footprint (another statement of its transaction, or more than the write names).
  if (!moved) {
    let outside = true;
    try {
      const again = await reads.readPreimage(tx, op, [...targets, ...pre.pages.map((p) => ({ source: p.source_id ?? 'default', slug: p.slug ?? '' }))], undefined, tx, new Set(), true);
      outside = movedOutsideFootprint(op, seen, pre, again, targets);
    } catch { /* silent-read-ok: unreadable leaves outside true, so the sample is uncomparable or moved, never a quiet pass */ }
    if (outside) {
      if (job.inTransaction) return uncomparable(op, 'in_transaction_other_write');
      moved = true;
    }
  }
  let back: { pages: unknown[]; links: unknown[] };
  try { back = await readBack(tx, targets, pageSet(targets, pre), reads.readStateColumns(tx), { op, links: reads.readLinksAmong(tx) }); } catch { return uncomparable(op, 'readback_failed'); }
  if (op === 'putPage' && !moved) {
    // The page as S has it must carry the revision W left it with: the one the write returned, or (in a transaction that wrote the page again) W's last image of it.
    let want = item.kept.revision;
    if (job.inTransaction) {
      const [r] = await q<{ rev: string | null }>(`SELECT n->>'knowledge_revision' AS rev FROM ${CAPTURE_IMAGES} WHERE xid = $1::text::xid8 AND rel = 'pages' AND alt && $2::text[] AND n IS NOT NULL ORDER BY seq DESC LIMIT 1`, [w, [pageAlt(targets[0]!)]]);
      want = r?.rev ?? undefined;
    }
    if (typeof want !== 'string' || (back.pages[0] as { knowledge_revision?: unknown } | null)?.knowledge_revision !== want) moved = true;
  }
  const then = item.then ?? [];
  return { t: 'write', op, v: WRITE_SAMPLE_FORMAT, producer_adapter_version: shadowAdapterVersion(), args: item.encoded, pre, post: encodeValue(back), moved, ...item.kept.said, ...(then.length ? { then: then.map((a) => encodeArgs(a, { left: CAPTURE_BUDGET_BYTES })) } : {}) };
}
