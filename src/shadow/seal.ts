/**
 * Carrying a clean follower from one serving process to the next (shadow follow). The child side is follow-child.ts
 * ("Sealing"); this is the serving side: the database checks that decide whether a seal may be written at close and
 * whether the next session may trust it.
 *
 * A seal says "every write this process committed is in the store or held as an obligation". What it cannot see is a
 * write by someone else. Wrapped gbrain processes leave a trace the child checks itself (they own the store in turn and
 * rewrite follower.json, or leave a line in follower-invalidations.jsonl). On a Postgres primary the writer hooks
 * (writer-hooks.ts) record other writing connections, but a record can be missing (a role with no way to write one,
 * both evidence tables locked, a row another transaction holds) or not move the evidence (a row refreshed that is not
 * the newest), so the seal does not rest on the records. Its token is the database's own count of what was written:
 *  - the basis (`readBasis`) is read just before a full pass starts (reconcile.ts): the server's statistics epoch
 *    (`pg_stat_database.stats_reset`, the postmaster start) and, for every relation the seed copied (seed.json, plus
 *    `page_projection_jobs`, which the pages read carries), its oid, relfilenode and the tuples inserted, updated and
 *    deleted (`pg_stat_user_tables`), plus the coverage-gap rows. It becomes the session's verified point once that
 *    pass restored the watermark, or once a carried seal is committed (the token it carried); a pass stopped at close
 *    leaves its own basis;
 *  - at close (`sealMark`) the token written is that basis plus this process's own committed writes since it, and only
 *    when the database shows exactly that: the counters may have moved by this process's own writes and nothing else.
 *    The own writes are an exact count (`countSealWrites`, postgres-engine/own-writes.ts: each write transaction reads
 *    its own counters before its first write and after its last, and books the difference once it committed), noted
 *    from the read that produced the mark on. The count can only fall short (a write it does not recognize, one sent
 *    before it was on, another engine in the process), never exceed, so any other change (a foreign write, whatever
 *    connection name it copies) leaves the counters ahead and refuses as `writes_since_verified`; no verified point
 *    refuses as `no_verified_mark`. A fresh reading at close is never sealed: it could include a write the follower
 *    never saw. The token is versioned (3); a token of another shape, the previous version's included, is refused as
 *    `mark_unreadable`;
 *  - at the next start (`quietSince`, from `confirmSeal`) the same read must show the same token (plus that process's
 *    own writes: counted from before it connected when it read the same token from disk at attach, since the seal was
 *    on disk before any of them, else from the moment the child handed the token back): any other new write (or an
 *    aborted one), a TRUNCATE or rewrite, a relation dropped, created or replaced, a statistics reset or a restarted
 *    server refuses it (resetting one table's counters moves the statistics epoch too: `stats_reset_changed`, pinned
 *    by test/e2e/shadow-seal-token.test.ts). Counters only prove what the server has flushed (a backend flushes at most about a minute
 *    after a write, and at exit), so the check also refuses while another connection to this database, of a login that
 *    can write a copied relation itself or through a role it can SET ROLE to, is not idle, went idle less than 61 s ago (`SETTLE_SECONDS`), or cannot be seen by the reading role
 *    (a read-only role, such as a monitoring agent, is never waited on), while a prepared transaction exists, while another connection
 *    has a write transaction open, and while a connection the hooks recorded is still connected (the cost: a writer
 *    with a write transaction open is refused until it commits or disconnects, and a writer the hooks recorded is
 *    refused until it disconnects, even after it commits: `other_writer_live`). The same activity checks run
 *    at close. The sealing process's own pool connections are left out of the activity checks (the open-write check
 *    only at close), not the counters: what it commits is published to the follower, and a write published after the
 *    follower closed is recorded as lost (follower.ts `close`), which voids the seal; an own write the count left out
 *    moves the counters past the token and refuses the seal. A connection is left out only when proven ours: its backend pid is one the
 *    server sent a live connection of the primary's ordinary pool (`poolPids`; the direct pool adds none), over
 *    that connection's own socket (the vendored driver's `backend_pids`), read before and after the activity read (`ownBackends`), so a pool connection held reserved or
 *    busy elsewhere in the process is proven too; a connection name proves nothing, since any client can set it, and a
 *    proof that cannot be made refuses (`own_backends_unproven`);
 *  - a login role that can write a brain table with no complete way to record evidence (`uncovered_roles` of
 *    writer-observations.ts) refuses at close and at the next start; a new coverage gap and a hook that is not working
 *    refuse the next start;
 *  - a server older than PostgreSQL 15 (statistics in shared memory), or `track_counts` off for this database or for a
 *    role in it, refuses: with the counters not kept nothing proves the database was untouched. A superuser who sets
 *    `track_counts = off` in its own session is not detectable.
 * Confirming takes two messages. After the first read the child takes the confirmation but stays invalid
 * (`seal_confirm_pending`, no continuity, its own full obligation kept). The check is then read once more: quiet, the
 * serving process sends `commitSeal` and only that makes the child valid; a write that began in between makes it send
 * `revokeSeal` instead, which invalidates the watermark again with a full obligation (follow-child.ts). A commit that
 * was sent but not acknowledged is revoked (`seal_commit_unacknowledged`); a commit the child cannot match to the
 * confirmation it holds drops the seal (`seal_commit_mismatch`).
 * The `config` counter is not counted (`SEAL_BOOKKEEPING_RELATIONS`: every session writes its own notes there), but `config`
 * also holds real settings (the access settings, for one). So the last check at close and at the next start compares every
 * `config` row of the database, read in the check's own snapshot, with the copy's: the row count and the interval digest of
 * the rows the copy was told (the reconciler's byte contract, follow-digest.ts), asked of the child (`relationDigest`). Any
 * key added or deleted on either side, or any value changed, refuses as `config_differs`; a child that does not answer
 * refuses as `read_failed`. A setting this process wrote that the copy has not yet applied refuses too (the cost: a full pass).
 * Row security is switched off inside these reads, so a policy that would hide a row makes the read fail (no seal)
 * instead of returning fewer rows. Any error, a timeout, or hooks that are not installed: no seal, or no confirmation.
 * PGLite never seals and never confirms (`pglite_no_db_continuity`): nothing on a PGLite primary proves no other process
 * opened and wrote it between two sessions, so each session keeps its own full obligation and its 5 s check runs a pass.
 * Every refusal names its reason (a short code), which the child records in follower.json `seal_outcome` for status.
 */
import type { BrainEngine } from '../core/engine.ts';
import type { OwnWriteLedger } from '../core/postgres-engine/own-writes.ts';
import type { ReadQuery, ReadSource } from './read-pool.ts';
import { readKeysetRows } from '../core/persistence/graduation-digest.ts';
import type { SeedIntervalDigest } from '../core/rust-engine/store.ts';
import { intervalDigest, rowDigest, sortKey } from './follow-digest.ts';
import { readSeedRecord, relationRead } from './seed.ts';
import { hooksIntact, readWriterHooksManifest, WRITER_EVIDENCE_TABLES, WRITER_HOOK_TRIGGER } from './writer-hooks.ts';
import { readWriterEvidence } from './writer-observations.ts';

const SEAL_READ_MS = 2_000;

import { PGLITE_NO_DB_CONTINUITY } from './follow-status.ts';
import { noteLostWrite } from './follow-child.ts';
import { captureReaderPool } from './pg-capture.ts';

export { PGLITE_NO_DB_CONTINUITY };

/** A seal check's answer: quiet, or refused with a short reason code. */
export type SealVerdict = { ok: true } | { ok: false; reason: string };
/** The mark to seal with, or the reason no seal may be written. */
export type SealMarkResult = { token: string } | { refused: string };

/** Whether this primary is checked through writer hooks (Postgres) or not at all (PGLite). */
export interface SealDeps {
  dir: string;
  reads: ReadSource;
  postgres: boolean;
  rpc: <T>(method: string, args?: Record<string, unknown>, timeoutMs?: number) => Promise<T>;
  /**
   * The serving process's primary engine: its pool connections are proven its own from the backend pids its driver
   * holds (`ownBackends`), and only those are left out of the activity checks. Left out, nothing is proven and nothing
   * is left out.
   */
  primary?: BrainEngine;
  /** Waits before each retry of a revoke the child did not acknowledge (default `REVOKE_RETRY_MS`). */
  revokeRetryMs?: readonly number[];
  /** Told when a revocation starts (its reason) and when the child acknowledged it (null): a close does not seal in between. */
  revoking?: (reason: string | null) => void;
  /** Resolves once this process's follower has sent the child every write it published (attach.ts, bounded there). */
  settle?: () => Promise<void>;
  /**
   * This process's own committed writes to the sealed relations (`countSealWrites`), set once the count is on. Left
   * out, or for a mark it holds no point for, every counter move since the mark refuses (the strict rule).
   */
  own?: OwnSealWrites;
}

/**
 * This process's exact own-write count (postgres-engine/own-writes.ts), as the seal uses it: `note(mark)` right after
 * the read that produced a mark (a basis, or the carried token the child hands back) returned, and `since(mark)` the
 * own counts of every transaction that opened after that note, by relation. Null for a mark never noted.
 */
export interface OwnSealWrites {
  note(mark: string): void;
  since(mark: string): ReadonlyMap<string, readonly [bigint, bigint, bigint]> | null;
  /** The relation oid a name meant when the count started (its counts are that relation's), or null. */
  oid(name: string): string | null;
  /** The ledger the wrapper books credited transactions into (own-write-credit.ts), and the seed's copied relations. */
  readonly ledger?: OwnWriteLedger;
  readonly copied?: readonly string[];
}

/**
 * Turns on the primary's own-write count for the sealed relations, so a close seals over this process's own writes
 * since the verified point (`sealMark`). Null on PGLite, without a seed record, before PostgreSQL 15, for a role that
 * may not force a statistics flush, or on any failure: the strict rule then stands. Writes sent before it resolves
 * are not counted, so a mark noted before refuses on them. `carried` is the token of the seal on disk, read before
 * this process connected: it is noted at the ledger's start, so the next start's confirmation counts every own write
 * (its start-up writes included) against it.
 */
export async function countSealWrites(d: Pick<SealDeps, 'dir' | 'postgres' | 'primary'>, carried: string | null = null): Promise<OwnSealWrites | null> {
  let ledger: OwnWriteLedger | null = null;
  let sealed: ReturnType<typeof sealedRelations> = null;
  try {
    const counting = d.postgres ? (d.primary as { countOwnWrites?: (names: readonly string[]) => Promise<OwnWriteLedger | null> } | undefined)?.countOwnWrites : undefined;
    sealed = sealedRelations(d.dir);
    if (counting && sealed) ledger = await counting.call(d.primary, sealed.names);
  } catch { ledger = null; } // silent-read-ok: no count keeps the strict rule, so every own write refuses the seal
  if (!ledger || !sealed) return null;
  // The carried token was read before this process wrote anything: every transaction counted from here wrote after it.
  const marks = new Map<string, number>(carried ? [[carried, ledger.mark()]] : []);
  return {
    note: (mark) => { marks.set(mark, ledger.mark()); }, // noted again: the later point wins, which can only count fewer
    since: (mark) => { const k = marks.get(mark); return k === undefined ? null : ledger.since(k); },
    oid: (name) => ledger.oids.get(name) ?? null,
    ledger,
    copied: sealed.required,
  };
}

/** A confirmation the child may have applied (it was sent) but did not acknowledge: it is revoked, named by this reason. */
export const SEAL_CONFIRM_UNACKNOWLEDGED = 'seal_confirm_unacknowledged';
/** A commit the child may have applied (it was sent) but did not acknowledge: revoked, named by this reason. */
export const SEAL_COMMIT_UNACKNOWLEDGED = 'seal_commit_unacknowledged';
/** The sealing process's own connections could not be proven: its pool reports no backend pids, or a proven connection closed during the read. */
export const OWN_BACKENDS_UNPROVEN = 'own_backends_unproven';
/** A close with no verified point (no full pass restored the watermark and no carried seal was committed): no seal. */
export const NO_VERIFIED_MARK = 'no_verified_mark';
/** A copied relation's counters moved since the verified point by more than this process's own counted writes: no seal. */
export const WRITES_SINCE_VERIFIED = 'writes_since_verified';
/** Waits before the retries of an unacknowledged revoke. */
export const REVOKE_RETRY_MS: readonly number[] = [1_000, 2_000, 5_000, 10_000, 30_000];
/**
 * What `confirmSeal` leaves behind. `doubt` null: the child's validity is what it says (no seal, refused, confirmed and
 * read quiet again, or revoked and acknowledged). A reason: a confirmation may be applied and no revoke was acknowledged
 * (a veto line may be on disk, but nothing shows the child read it), so the caller withdraws it again and runs a fresh
 * full pass, and a close does not seal.
 */
/** `basis`: the token of a carried seal the child committed, the session's verified point from then on (`sealMark`). */
export interface SealConfirmOutcome { doubt: string | null; basis?: string | null }
const SETTLED: SealConfirmOutcome = { doubt: null };

/**
 * Relations every session writes just by running (settings, the consumer heartbeat, the notifier lease, and the writer
 * evidence the hooks add for each write): none is brain content, so `changed()` does not count their writes. The hooks still
 * record every writer (TABLES_SQL is unchanged). `config` also holds real settings, which `config_differs` checks instead.
 */
export const SEAL_BOOKKEEPING_RELATIONS: readonly string[] = ['config', 'persistence_consumers', 'sync_notifier_leases', 'engine_writer_sessions', 'engine_writer_observations'];

/** The copy's settings differ from the database's (a key added, deleted or changed, on either side): no seal. */
export const CONFIG_DIFFERS = 'config_differs';
const CONFIG_RELATION = 'config';
const CONFIG_PAGE_ROWS = 1_000;

/** Tables the seed copies without a relation of their own: the pages read carries `page_projection_jobs` (seed-gaps.ts `carried`). */
export const SEAL_CARRIED_TABLES: readonly string[] = ['page_projection_jobs'];

/**
 * The token's shape version. A token of another version is refused as `mark_unreadable`: the writer fingerprint of an
 * older build has none, and a version 2 token was read fresh at close, so it may have absorbed a foreign write.
 */
const TOKEN_VERSION = 3;

/** Statistics are in shared memory (flushed by each backend, readable at once) from PostgreSQL 15. */
const MIN_SERVER_VERSION = 150_000;
/** A backend flushes its counters when it goes idle, at the latest about a minute after a write; a connection that went idle less than this ago may hold unflushed counts. */
const SETTLE_SECONDS = 61;

/** A copied relation as the database knows it: identity and cumulative tuple counts (decimal strings, compared as integers). */
interface Rel { oid: string; relfilenode: string; ins: string; upd: string; del: string }
/** What a Postgres seal records: the sealing process's connection name, the statistics and server epoch, the copied relations (null: the table does not exist) and the coverage gaps then. */
interface Mark { v: typeof TOKEN_VERSION; app: string; stats_reset: string; postmaster: string; rels: Record<string, Rel | null>; gaps: number; gaps_max: string }

const READ_FAILED = 'read_failed';
const bounded = <T>(work: Promise<T>, onTimeout: T): Promise<T> => Promise.race([
  work,
  new Promise<T>((resolve) => { const t = setTimeout(() => resolve(onTimeout), SEAL_READ_MS); (t as { unref?: () => void }).unref?.(); }),
]);

const isCount = (v: unknown): v is string => typeof v === 'string' && /^\d+$/.test(v);
const isRel = (v: unknown): v is Rel => { const r = v as Rel; return !!r && typeof r === 'object' && isCount(r.oid) && isCount(r.relfilenode) && isCount(r.ins) && isCount(r.upd) && isCount(r.del); };
const isMark = (v: unknown): v is Mark => {
  const m = v as Mark;
  return !!m && typeof m === 'object' && m.v === TOKEN_VERSION && typeof m.app === 'string' && typeof m.stats_reset === 'string' && typeof m.postmaster === 'string'
    && !!m.rels && typeof m.rels === 'object' && !Array.isArray(m.rels) && Object.values(m.rels).every((r) => r === null || isRel(r))
    && Number.isInteger(m.gaps) && typeof m.gaps_max === 'string';
};

/**
 * Server facts: the version, whether counters are kept (this session's setting, and any database or role setting for
 * this database that turns `track_counts` off: a connection opened later gets it), this connection's name, and the
 * statistics and server epoch. The snapshot of statistics is dropped first, so the counters read next are current.
 */
const FACTS_SQL = `SELECT current_setting('server_version_num')::int AS version, current_setting('track_counts') AS track_counts,
  EXISTS (SELECT 1 FROM pg_catalog.pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) AS c
    WHERE s.setdatabase IN (0, (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()))
      AND c ~* '^track_counts=' AND c !~* '^track_counts=(on|true|yes|1|t|tr|tru|y|ye)$') AS counts_role_off,
  current_setting('application_name') AS app,
  coalesce((SELECT extract(epoch FROM stats_reset)::text FROM pg_catalog.pg_stat_database WHERE datname = current_database()), '') AS stats_reset,
  extract(epoch FROM pg_catalog.pg_postmaster_start_time())::text AS postmaster,
  current_database()::text AS db, has_function_privilege('pg_catalog.pg_control_system()', 'EXECUTE') AS can_sysid`;

/**
 * Whether the role `u` (a pg_stat_activity usesysid, the login) can change a copied relation ($3 names), itself or
 * through any role it can switch to with SET ROLE: pg_stat_activity names the login, not the role it switched to, so a
 * NOINHERIT login whose own grants are empty can still write as a NOLOGIN role it is a member of. The reach is the
 * writer-evidence audit's (writer-observations.ts): pg_has_role(..., 'SET') on PostgreSQL 16 and later, membership on
 * 15, both transitive. Only such a login can move the token's counters, so only its sessions are waited on. A session
 * with no role is counted (unknown). A login that reaches no writer role (a monitoring agent) is never waited on,
 * whether its session is visible or not.
 */
const CAN_WRITE = (u: string): string => `(${u} IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r
      WHERE (r.oid = ${u} OR CASE WHEN current_setting('server_version_num')::int >= 160000 THEN pg_has_role(${u}, r.oid, 'SET') ELSE pg_has_role(${u}, r.oid, 'MEMBER') END)
        AND EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema() AND c.relkind = 'r' AND c.relname::text = ANY($3::text[])
            AND (has_table_privilege(r.oid, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE') OR has_any_column_privilege(r.oid, c.oid, 'INSERT') OR has_any_column_privilege(r.oid, c.oid, 'UPDATE')))))`;

/**
 * The other connections to this database that carry this connection's name: the candidates for the sealing process's
 * own pool connections. A name proves nothing (any client can set it); `ownBackends` proves which are ours.
 */
const NAMED_SQL = `SELECT a.pid FROM pg_catalog.pg_stat_activity a /* own backends */
  WHERE a.datname = current_database() AND a.pid <> pg_backend_pid() AND coalesce(a.application_name, '') = $1`;

/**
 * Who could have written, or still be about to be seen writing. $1 backend pids left out of the open-write check,
 * $2 backend pids left out of the other checks (both only pids proven to be the sealing process's own pool
 * connections, from the pids their driver holds; never a connection name), $3 the copied relations.
 *  writing  another backend has a transaction with a write open (a transaction id is assigned at the first write);
 *  prepared a prepared transaction exists in this database (it holds locks and has no backend);
 *  live     a connection the hooks recorded as a writer is still connected, however old its row (its next write may not
 *           leave a new row);
 *  recent   another client connection of a login that can write a copied relation (CAN_WRITE) is not idle or went
 *           idle less than SETTLE_SECONDS ago (its counters may not be flushed yet);
 *  unseen   a backend of such a role (or of no role) whose row this role may not see: without superuser or
 *           pg_read_all_stats, another role's row shows pid, usesysid, usename and application_name but NULL state,
 *           backend_xid, state_change and backend_type (PostgreSQL 16 and 17), so neither its open write nor its
 *           unflushed counters can be ruled out;
 *  gaps     the coverage-gap rows.
 */
const ACTIVITY_SQL = `SELECT
  (SELECT count(*)::int FROM pg_catalog.pg_stat_activity a WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()
    AND a.backend_xid IS NOT NULL AND a.backend_type <> 'autovacuum worker' AND NOT (a.pid = ANY($1::int[]))) AS writing,
  (SELECT count(*)::int FROM pg_catalog.pg_prepared_xacts WHERE database = current_database()) AS prepared,
  (SELECT count(*)::int FROM engine_writer_sessions s WHERE NOT (s.backend_pid = ANY($2::int[]))
    AND EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity a WHERE a.pid = s.backend_pid AND a.datname = current_database())) AS live,
  (SELECT count(*)::int FROM pg_catalog.pg_stat_activity a WHERE a.datname = current_database() AND a.backend_type = 'client backend' AND a.pid <> pg_backend_pid()
    AND NOT (a.pid = ANY($2::int[]))
    AND (a.state IS DISTINCT FROM 'idle' OR a.state_change IS NULL OR a.state_change > clock_timestamp() - interval '${SETTLE_SECONDS} seconds')
    AND ${CAN_WRITE('a.usesysid')}) AS recent,
  (SELECT count(*)::int FROM pg_catalog.pg_stat_activity a WHERE a.datname = current_database() AND a.backend_type IS NULL AND a.pid <> pg_backend_pid()
    AND NOT (a.pid = ANY($2::int[])) AND ${CAN_WRITE('a.usesysid')}) AS unseen,
  (SELECT count(*)::int FROM engine_writer_coverage_gaps) AS gaps,
  (SELECT coalesce(max(created_at)::text, '') FROM engine_writer_coverage_gaps) AS gaps_max`;

/** The copied relations that exist (as ordinary tables of the current schema), with identity and counters. $1 names. */
/** The coverage-gap rows, as the activity read counts them. */
const GAPS_SQL = `SELECT count(*)::int AS gaps, coalesce(max(created_at)::text, '') AS gaps_max FROM engine_writer_coverage_gaps`;

const RELS_SQL = `SELECT c.relname::text AS name, c.oid::text AS oid, c.relfilenode::text AS relfilenode,
  coalesce(t.n_tup_ins, 0)::text AS ins, coalesce(t.n_tup_upd, 0)::text AS upd, coalesce(t.n_tup_del, 0)::text AS del
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_catalog.pg_stat_user_tables t ON t.relid = c.oid
  WHERE n.nspname = current_schema() AND c.relkind = 'r' AND c.relname::text = ANY($1::text[])`;

type Observed = Omit<Mark, 'v'>;

/** A postgres.js pool, as far as `ownBackends` uses it: the vendored driver's `backend_pids` (vendor/postgres src/index.js). */
interface PidPool { backend_pids?: unknown }
/** The primary's server as the seal reads it: system identifier (null when the role may not read it), postmaster start, database. */
interface ServerId { sysid: string | null; postmaster: string; db: string | null }

/**
 * The backend pids of the primary's live connections, whatever they are doing (idle, running a statement, or held
 * reserved by another part of the process, such as the persistence consumer's idle lane), in its ordinary pool and in
 * the pool of this process's live write-capture reader of it (pg-capture.ts `captureReaderPool`). Each
 * pid is the one the server sent that connection over its own socket at startup (BackendKeyData), so another client
 * cannot claim it by copying this process's connection name. The direct pool of a dual-pool brain (Supabase, or an
 * explicit direct URL) adds no pid: nothing yet proves which server each of its sockets reached, so its connections
 * are checked as any other, and a dual-pool brain whose direct pool was used recently does not seal. Null when a pool reports none (a driver without the accessor): refused as
 * `own_backends_unproven` when a connection carries this process's name. No primary, or one without a pool (PGLite):
 * nothing proven, nothing left out.
 */
function poolPids(primary: BrainEngine | undefined, _server: ServerId): number[] | null {
  if (!primary) return [];
  const pools: Array<PidPool | null | undefined> = [];
  try {
    pools.push((primary as unknown as { sql?: PidPool }).sql);
    // The write-capture reader's own one-connection pool (pg-capture.ts), only while it is this process's live reader of
    // `primary`: its connection carries this process's name and ticks every 250 ms, so without its pid a quiet session
    // never confirms its seal. A reconnect gives it a new pid, which `stillOwn` sees, so the read is then refused.
    pools.push(captureReaderPool(primary));
    // The direct pool adds no pid (the lane owner's ruling readiness-10635:1503-PST): until the driver proves each
    // socket, its connections are checked as any other connection, so a recently active one refuses the seal.
  } catch { return null; } // silent-read-ok: a torn-down pool proves nothing, refused as own_backends_unproven
  const out: number[] = [];
  for (const pool of pools) {
    if (!pool) continue;
    const pids = pool.backend_pids;
    if (!Array.isArray(pids)) return null;
    out.push(...pids.filter((pid): pid is number => Number.isInteger(pid)));
  }
  return out;
}

/**
 * Which of `named` (connections that carry this process's name) are this process's own pool connections: those whose
 * pid the pool holds. `poolPids` is read again after the activity read (`stillOwn`): a proven connection that closed in
 * between could have had its pid taken by a new backend, so the read is then refused rather than trusted.
 */
function ownBackends(primary: BrainEngine | undefined, named: number[], server: ServerId): number[] | null {
  if (named.length === 0) return [];
  const pids = poolPids(primary, server);
  if (!pids) return null;
  const held = new Set(pids);
  return named.filter((pid) => held.has(pid));
}

function stillOwn(primary: BrainEngine | undefined, proven: number[], server: ServerId): boolean {
  if (proven.length === 0) return true;
  const pids = poolPids(primary, server);
  if (!pids) return false;
  const held = new Set(pids);
  return proven.every((pid) => held.has(pid));
}

/**
 * The common read of a seal and of its check, in the order the refusals are decided: server and counters, then who is
 * connected or writing, then the relations. Only this backend and the sealing process's own pool connections proven by
 * their driver's backend pids (`ownBackends`) are left out of the activity checks; the open-write check leaves out the proven ones only
 * at the seal (`mark` null). A connection name proves nothing: a previous sealing process's name is not left out either.
 */
async function observe(tx: BrainEngine, query: ReadQuery, names: string[], mark: Mark | null, primary: BrainEngine | undefined): Promise<Observed | { refused: string }> {
  await query('SELECT pg_catalog.pg_stat_clear_snapshot()');
  const [facts] = await query(FACTS_SQL);
  if (!facts || typeof facts.version !== 'number' || !Number.isInteger(facts.version) || typeof facts.app !== 'string' || typeof facts.stats_reset !== 'string' || typeof facts.postmaster !== 'string') return { refused: 'mark_unreadable' };
  if (facts.version < MIN_SERVER_VERSION) return { refused: 'postgres_version_old' };
  if (String(facts.track_counts).toLowerCase() !== 'on' || facts.counts_role_off !== false) return { refused: 'track_counts_off' };
  const named = (await query(NAMED_SQL, [facts.app])).map((r) => Number(r.pid)).filter((pid) => Number.isInteger(pid));
  const sysid = facts.can_sysid === true ? (await query('SELECT system_identifier::text AS id FROM pg_catalog.pg_control_system()'))[0]?.id : null;
  const server: ServerId = { sysid: typeof sysid === 'string' ? sysid : null, postmaster: facts.postmaster, db: typeof facts.db === 'string' ? facts.db : null };
  const own = ownBackends(primary, named, server);
  if (!own) return { refused: OWN_BACKENDS_UNPROVEN };
  const [act] = await query(ACTIVITY_SQL, [mark ? [] : own, own, names]);
  if (!stillOwn(primary, own, server)) return { refused: OWN_BACKENDS_UNPROVEN };
  if (!act) return { refused: 'mark_unreadable' };
  if (act.writing !== 0) return { refused: 'other_writer_open' };
  if (act.prepared !== 0) return { refused: 'prepared_transaction' };
  if (act.live !== 0) return { refused: 'other_writer_live' };
  if (act.recent !== 0) return { refused: 'other_backend_recent' };
  if (act.unseen !== 0) return { refused: 'other_backend_unseen' };
  const found = new Map((await query(RELS_SQL, [names])).map((r) => [r.name as string, r as unknown as Rel]));
  const rels: Record<string, Rel | null> = {};
  for (const name of names) { const r = found.get(name); rels[name] = r && isRel(r) ? { oid: r.oid, relfilenode: r.relfilenode, ins: r.ins, upd: r.upd, del: r.del } : null; }
  if (typeof act.gaps !== 'number' || !Number.isInteger(act.gaps) || typeof act.gaps_max !== 'string') return { refused: 'mark_unreadable' };
  return { app: facts.app, stats_reset: facts.stats_reset, postmaster: facts.postmaster, rels, gaps: act.gaps, gaps_max: act.gaps_max };
}

/** A login role that can write a brain table but has no complete way to record evidence refuses (writer-observations.ts `uncovered_roles`). */
async function uncoveredWriterRoles(tx: BrainEngine): Promise<boolean> {
  return (await readWriterEvidence(tx, new Date(), true, WRITER_HOOK_TRIGGER, WRITER_EVIDENCE_TABLES)).uncovered_roles !== 0;
}

const WRITES_SINCE_SEAL = 'writes_since_seal';

/**
 * The digest the child answers for its whole `config` relation. Asked before the read transaction opens, because that
 * transaction's snapshot is fixed by its first statement: a setting written while the child answers is then in the rows
 * the comparison reads, and refuses. A child that does not answer throws, which the caller turns into a refusal (`read_failed`).
 */
const copyConfigDigest = (d: Pick<SealDeps, 'rpc'>): Promise<SeedIntervalDigest | null | undefined> =>
  d.rpc<SeedIntervalDigest>('relationDigest', { relation: CONFIG_RELATION, lo: null, hi: null }, SEAL_READ_MS);

/**
 * Whether the copy's `config` rows (`copy`, its digest) differ from the database's, read in the caller's snapshot (`tx`): every
 * row, paged in key order, digested as the reconciler digests an interval.
 */
async function configDiffers(copy: SeedIntervalDigest | null | undefined, tx: BrainEngine): Promise<boolean> {
  const plan = await relationRead(tx, CONFIG_RELATION, ['key']);
  const rows: Array<{ sort: Buffer; digest: Buffer }> = [];
  for (let after: readonly string[] | null = null; ;) {
    const page = await readKeysetRows(tx, plan, after, CONFIG_PAGE_ROWS);
    for (const r of page) rows.push({ sort: sortKey(plan.key, r.key), digest: rowDigest(r.values) });
    if (page.length < CONFIG_PAGE_ROWS) break;
    after = page[page.length - 1]!.key;
  }
  return copy?.rows !== rows.length || copy.digest !== intervalDigest(rows).toString('hex');
}

/** What differs between the token's relations and these, as a reason: a statistics epoch or server restart first, then identity, then the counters. */
function changed(mark: Mark, now: Observed): string | null {
  if (now.stats_reset !== mark.stats_reset) return 'stats_reset_changed';
  if (now.postmaster !== mark.postmaster) return 'postmaster_restarted';
  const names = Object.keys(mark.rels);
  for (const name of names) {
    const was = mark.rels[name]!, is = now.rels[name]!;
    if (was !== null && is === null) return 'relation_missing';
    if (was === null && is !== null) return 'relation_added';
  }
  for (const name of names) if (mark.rels[name] !== null && mark.rels[name]!.oid !== now.rels[name]!.oid) return 'relation_oid_changed';
  for (const name of names) if (mark.rels[name] !== null && mark.rels[name]!.relfilenode !== now.rels[name]!.relfilenode) return 'relfilenode_changed';
  const counters = (r: Rel): bigint[] => [BigInt(r.ins), BigInt(r.upd), BigInt(r.del)];
  const moved: boolean[] = [];
  for (const name of names) {
    const was = mark.rels[name], is = now.rels[name];
    if (!was || !is || SEAL_BOOKKEEPING_RELATIONS.includes(name)) continue;
    const a = counters(was), b = counters(is);
    if (b.some((n, i) => n < a[i]!)) return 'counter_decreased';
    moved.push(b.some((n, i) => n > a[i]!));
  }
  return moved.some(Boolean) ? WRITES_SINCE_SEAL : null;
}

/**
 * The counters a mark allows now: the mark's, plus this process's own committed writes since it (`OwnSealWrites`),
 * read before and after the database read (`observe` in `read`). Refused as `writes_since_verified` when an own
 * transaction was counted in between (the read may or may not hold it) or holds rows of a relation the mark has none
 * of, and as `relation_oid_changed` when a credited name meant another relation when the count started. Only the reading before counts: whatever the ledger holds then is already in the counters (a count enters it
 * only after its commit forced the statistics flush), so a foreign write cannot hide behind an own one booked later.
 */
async function withOwn(d: Pick<SealDeps, 'own'>, token: string, was: Mark, read: () => Promise<Observed | { refused: string }>): Promise<{ expected: Mark; seen: Observed } | { refused: string }> {
  // The bookkeeping relations are left out of the credit as they are out of `changed`: their own writes neither credit
  // nor refuse.
  const own = (): ReadonlyMap<string, readonly [bigint, bigint, bigint]> | null => {
    const since = d.own?.since(token) ?? null;
    return since && new Map([...since].filter(([name]) => !SEAL_BOOKKEEPING_RELATIONS.includes(name)));
  };
  const before = own();
  const seen = await read();
  if ('refused' in seen) return seen;
  const after = own();
  const key = (m: typeof before): string => JSON.stringify([...(m ?? new Map()).entries()].map(([n, c]) => [n, c.map(String)]).sort());
  if (key(before) !== key(after)) return { refused: WRITES_SINCE_VERIFIED };
  const rels: Record<string, Rel | null> = { ...was.rels };
  for (const [name, [ins, upd, del]] of before ?? []) {
    if (!(name in rels) || (ins === 0n && upd === 0n && del === 0n)) continue;
    const r = rels[name];
    if (!r) return { refused: WRITES_SINCE_VERIFIED };
    // Counted on the relation the name meant when the count started: renamed away or replaced since, the credit is
    // another relation's writes, and could hide a foreign write to the one the mark reads.
    if (d.own!.oid(name) !== r.oid) return { refused: 'relation_oid_changed' };
    rels[name] = { ...r, ins: String(BigInt(r.ins) + ins), upd: String(BigInt(r.upd) + upd), del: String(BigInt(r.del) + del) };
  }
  return { expected: { ...was, rels }, seen };
}

/** The relations a mark covers: every relation the seed copied, plus the carried tables; and those that must exist. */
function sealedRelations(dir: string): { names: string[]; required: string[] } | null {
  const seed = readSeedRecord(dir);
  if (!seed) return null;
  const copied = Object.entries(seed.relations ?? {});
  return { names: [...new Set([...copied.map(([name]) => name), ...SEAL_CARRIED_TABLES])], required: copied.filter(([, r]) => !r?.absent).map(([name]) => name) };
}

/**
 * The basis: the database's counters as a mark (the token's shape), read just before a full pass starts, so the pass
 * covers every write the counters hold. No activity checks: a write in flight either commits before the pass starts
 * (the pass covers it; its counters may still differ at close, a false refusal) or after (the counters differ at close,
 * refused). Null on PGLite, without hooks or seed, with counters not kept, on any failure or timeout: that pass then
 * leaves no verified point and the close does not seal.
 */
export async function readBasis(d: Pick<SealDeps, 'dir' | 'reads' | 'postgres' | 'own'>): Promise<string | null> {
  if (!d.postgres) return null;
  if (readWriterHooksManifest(d.dir)?.state !== 'installed') return null;
  const sealed = sealedRelations(d.dir);
  if (!sealed) return null;
  const read = d.reads.read(async (_tx, query): Promise<string | null> => {
    await query('SET LOCAL row_security = off');
    await query('SELECT pg_catalog.pg_stat_clear_snapshot()');
    const [facts] = await query(FACTS_SQL);
    if (!facts || typeof facts.version !== 'number' || facts.version < MIN_SERVER_VERSION || typeof facts.app !== 'string' || typeof facts.stats_reset !== 'string' || typeof facts.postmaster !== 'string') return null;
    if (String(facts.track_counts).toLowerCase() !== 'on' || facts.counts_role_off !== false) return null;
    const found = new Map((await query(RELS_SQL, [sealed.names])).map((r) => [r.name as string, r as unknown as Rel]));
    const rels: Record<string, Rel | null> = {};
    for (const name of sealed.names) { const r = found.get(name); rels[name] = r && isRel(r) ? { oid: r.oid, relfilenode: r.relfilenode, ins: r.ins, upd: r.upd, del: r.del } : null; }
    if (sealed.required.some((name) => rels[name] === null)) return null;
    const [gaps] = await query(GAPS_SQL);
    const mark = { v: TOKEN_VERSION, app: facts.app, stats_reset: facts.stats_reset, postmaster: facts.postmaster, rels, gaps: gaps?.gaps, gaps_max: gaps?.gaps_max };
    if (!isMark(mark)) return null;
    const token = JSON.stringify(mark);
    d.own?.note(token); // after the counters were read: every own transaction counted since it opened after this read
    return token;
  }).catch((): null => null); // silent-read-ok: no basis means this pass leaves no verified point, so the close does not seal
  return bounded(read, null);
}

/**
 * The mark to seal with: the basis itself (the counters the follower's state is proven from), when the database still
 * shows it and nothing else forbids a seal; or the reason no seal may be written (PGLite; no verified point; another
 * process may still be writing, or is connected and may write unrecorded; any write since the basis; a role that
 * cannot record its writes; a coverage gap or a broken hook; counters not kept; no seed record; the hooks are not
 * installed; the read failed or timed out). The child keeps the token as it is and hands it back at the next start.
 */
export async function sealMark(d: Pick<SealDeps, 'dir' | 'reads' | 'postgres' | 'primary' | 'rpc' | 'own'>, basis: string | null): Promise<SealMarkResult> {
  if (!d.postgres) return { refused: PGLITE_NO_DB_CONTINUITY };
  if (readWriterHooksManifest(d.dir)?.state !== 'installed') return { refused: 'hooks_not_installed' };
  const sealed = sealedRelations(d.dir);
  if (!sealed) return { refused: 'seed_unreadable' };
  if (basis === null) return { refused: NO_VERIFIED_MARK };
  let parsed: unknown = null;
  try { parsed = JSON.parse(basis); } catch { parsed = null; } // silent-read-ok: an unreadable basis refuses the seal
  if (!isMark(parsed)) return { refused: 'mark_unreadable' };
  const was = parsed;
  // The basis must cover what the seal covers now: a relation the seed names that the basis does not is not proven.
  if (sealed.names.some((name) => !(name in was.rels))) return { refused: 'mark_unreadable' };
  const read = copyConfigDigest(d).then((copy) => d.reads.read(async (tx, query): Promise<SealMarkResult> => {
    await query('SET LOCAL row_security = off');
    const read = await withOwn(d, basis, was, () => observe(tx, query, Object.keys(was.rels), null, d.primary));
    if ('refused' in read) return read;
    const { expected, seen } = read;
    const moved = changed(expected, seen);
    if (moved) return { refused: moved === WRITES_SINCE_SEAL ? WRITES_SINCE_VERIFIED : moved };
    if (sealed.required.some((name) => seen.rels[name] === null)) return { refused: 'relation_missing' };
    if (seen.gaps !== was.gaps || seen.gaps_max !== was.gaps_max) return { refused: 'coverage_gap' };
    if (await uncoveredWriterRoles(tx)) return { refused: 'uncovered_writer_role' };
    if (!await hooksIntact(tx)) return { refused: 'hook_missing' };
    if (await configDiffers(copy, tx)) return { refused: CONFIG_DIFFERS };
    // The token is what the counters hold now: the basis plus the own writes the follower published since.
    return { token: JSON.stringify(expected.rels) === JSON.stringify(was.rels) ? basis : JSON.stringify(expected) };
  })).catch((): SealMarkResult => ({ refused: READ_FAILED })); // silent-read-ok: a refusal is "no seal", so a failed read fails closed and the next session needs a full pass
  return bounded(read, { refused: 'read_timeout' });
}

/** Whether the database shows what the mark recorded (nobody wrote, nobody is about to be seen writing, no gap), with every hook still working. */
export async function quietSince(d: Pick<SealDeps, 'dir' | 'reads' | 'postgres' | 'primary' | 'rpc' | 'own'>, token: string | null): Promise<SealVerdict> {
  if (!d.postgres) return { ok: false, reason: PGLITE_NO_DB_CONTINUITY };
  if (readWriterHooksManifest(d.dir)?.state !== 'installed') return { ok: false, reason: 'hooks_not_installed' };
  let mark: unknown = null;
  try { mark = token === null ? null : JSON.parse(token); } catch { mark = null; } // silent-read-ok: an unreadable mark refuses the seal
  if (token === null || !isMark(mark)) return { ok: false, reason: 'mark_unreadable' };
  const was = mark, at = token;
  const read = copyConfigDigest(d).then((copy) => d.reads.read(async (tx, query): Promise<SealVerdict> => {
    await query('SET LOCAL row_security = off');
    const read = await withOwn(d, at, was, () => observe(tx, query, Object.keys(was.rels), was, d.primary));
    if ('refused' in read) return { ok: false, reason: read.refused === WRITES_SINCE_VERIFIED ? WRITES_SINCE_SEAL : read.refused };
    const { expected, seen } = read;
    const moved = changed(expected, seen);
    if (moved) return { ok: false, reason: moved };
    if (seen.gaps !== was.gaps || seen.gaps_max !== was.gaps_max) return { ok: false, reason: 'coverage_gap' };
    if (await uncoveredWriterRoles(tx)) return { ok: false, reason: 'uncovered_writer_role' };
    if (!await hooksIntact(tx)) return { ok: false, reason: 'hook_missing' };
    if (await configDiffers(copy, tx)) return { ok: false, reason: CONFIG_DIFFERS };
    return { ok: true };
  })).catch((): SealVerdict => ({ ok: false, reason: READ_FAILED })); // silent-read-ok: a refusal keeps the obligation, so a failed read fails closed
  return bounded(read, { ok: false, reason: 'read_timeout' });
}

/**
 * Confirms (or refuses) the seal the owner child took over at its start, if there is one. Never rejects. A child that
 * took no seal, or a read that fails before anything is sent, changes nothing: the session's own full obligation stays
 * until a full pass. Once the child took a confirmation the check is read again: a write that began after the first
 * read (and before the child applied the verdict) makes the child withdraw the confirmation (`revokeSeal`), a failed
 * second read included. A confirmation that was sent but not acknowledged is revoked too: a timeout is not a
 * cancellation, and a lost answer does not prove the child did not apply it (`seal_confirm_unacknowledged`).
 */
export async function confirmSeal(d: SealDeps): Promise<SealConfirmOutcome> {
  let pending: { db_at: string | null } | null | undefined;
  try {
    pending = (await d.rpc<{ pending_seal?: { db_at: string | null } | null }>('state', {}, 10_000))?.pending_seal;
  } catch { return SETTLED; } // silent-read-ok: nothing was sent, so the child keeps its own full obligation until a full pass
  if (!pending) return SETTLED;
  // The child held the token before it answered: an own transaction that opens from here wrote after it was read.
  if (typeof pending.db_at === 'string' && d.own?.since(pending.db_at) === null) d.own.note(pending.db_at);
  // This process's own setting write (the persistence consumer's compaction record at start) may not have reached the copy yet: read once more after it has.
  const at = pending.db_at ?? null;
  const check = async (): Promise<SealVerdict> => { const v = await quietSince(d, at); return v.ok || v.reason !== CONFIG_DIFFERS || !d.settle ? v : d.settle().then(() => quietSince(d, at)); };
  const verdict = await check();
  try {
    await d.rpc('confirmSeal', { db_at: pending.db_at ?? null, ok: verdict.ok, reason: verdict.ok ? null : verdict.reason }, 10_000);
  } catch {
    // A refusal that did not arrive leaves the obligation; a confirmation that may have arrived is revoked.
    return verdict.ok ? revoke(d, SEAL_CONFIRM_UNACKNOWLEDGED) : SETTLED;
  }
  if (!verdict.ok) return SETTLED;
  // The child holds the confirmation invalid until the commit, sent only once a second read is quiet too.
  const again = await check();
  if (!again.ok) return revoke(d, again.reason);
  try {
    await d.rpc('commitSeal', { db_at: pending.db_at ?? null }, 10_000);
  } catch {
    return revoke(d, SEAL_COMMIT_UNACKNOWLEDGED); // a lost answer does not prove the child did not apply it
  }
  // Committed: the child is valid from the carried token, which is the previous session's own basis.
  return { doubt: null, basis: pending.db_at ?? null };
}

/**
 * Withdraws a confirmation the child may hold. First a veto the child reads on its own, whatever happens to the pipe:
 * a line in its invalidation file (follow-child.ts), which leaves it invalid with a full obligation once read. Then
 * `revokeSeal`, sent again after each wait in `revokeRetryMs` (a refused send or a lost answer is not the end of it).
 * Settled only when the child acknowledged a revoke: a line on disk is not proof a live child read it, so when every
 * revoke failed the doubt is returned (and `revoking` stays set, so the close does not seal) whether or not the line
 * was written. The first check then withdraws the confirmation again and runs a fresh full pass (reconcile.ts).
 */
async function revoke(d: SealDeps, reason: string): Promise<SealConfirmOutcome> {
  d.revoking?.(reason);
  noteLostWrite(d.dir, `seal_revoked:${reason}`); // a failed line leaves the revokes below, then the doubt
  const waits = d.revokeRetryMs ?? REVOKE_RETRY_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      await d.rpc('revokeSeal', { reason }, 10_000);
      d.revoking?.(null);
      return SETTLED;
    } catch { /* not acknowledged: sent again after the next wait */ } // silent-read-ok: the veto line stands and the revoke is retried; a doubt left at the end is returned
    if (attempt >= waits.length) break;
    const ms = waits[attempt]!;
    await new Promise<void>((resolve) => { const t = setTimeout(resolve, ms); (t as { unref?: () => void }).unref?.(); });
  }
  return { doubt: reason };
}
