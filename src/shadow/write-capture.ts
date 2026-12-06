/**
 * Write comparisons, the serving process's part (write-compare.ts has the design). For a sampled write the wrapper's member goes
 * through `wrap`: a write outside the pilot is sent as a bare `capability_missing` count by family. On PGLite a pilot write outside a
 * transaction first copies the rows it touches from the primary in one snapshot (an awaited read, sampled writes only, bounded
 * and fail-open like the follower's own pre-read), runs untouched, and then, off the request path, reads the changed rows back
 * and sends the sample. On Postgres a pilot write runs when it is called, inside or outside a transaction, with nothing held, deferred
 * or read before it: the write capture (capture-hooks.ts) records the rows its transaction changed, and pg-capture.ts reads the before
 * and after pictures from it once the transaction has committed. Nothing here changes a write's outcome, its order or fails it.
 */
import type { BrainEngine } from '../core/engine.ts';
import { hasCapability } from '../core/engine-capabilities.ts';
import { DIGEST_SESSION_SETTINGS, digestQuery } from '../core/persistence/graduation-digest.ts';
import { CAPTURE_BUDGET_BYTES, decodeValue, encodeArgs, encodeValue } from './codec.ts';
import { pageSearchVectorSql } from '../core/fts-language.ts';
import { relationRead } from './seed.ts';
import { capturedFrom } from './capture-hooks.ts';
import { captureReader, type CaptureMark, type CaptureReader, type CaptureReads, type CapturedWrite } from './pg-capture.ts';
import { shadowAdapterVersion } from './adapter-identity.ts';
import { footprint, ID_TARGET_WRITES, LATE_READERS, MAX_DROPPED, MAX_PRE_LINKS, MAX_PRE_PAGES, movedOutsideFootprint, PILOT_WRITES, pageRefs, pageSet, PURE_LOCK, readBack, readBackText, temporalLinkWrite, WRITE_SAMPLE_FORMAT, writeFamily, writeReturn, type LinksAmongRead, type PageRef, type PreImage, type StateColumnsRead, type WriteEvent } from './write-compare.ts';
import { isTemporalLinkType } from '../core/link-validity.ts';
import { sqlWrites } from './sql-writes.ts';
import { memberKind } from './write-map.ts';
import { configKeys, familyJudge, familyKey, familySampling, FAMILY_SKIPS, FAMILY_WRITES, heldBytes, MAX_FAMILY_SCOPE_BYTES, type FamilyLogEntry, type FamilyPre } from './write-families.ts';
import { closeHold, closeHoldInOrder, holdIdle, newHold, plainArgs, registerRootHold, rootHold, rootHoldBusy, type StatementHold } from './statement-hold.ts';
import { COMPLETE_WRITE_PURGE_PROBE_SQL, COMPLETE_WRITE_SQL, ENSURE_COUNTERS_SQL, LOCK_COUNTERS_SQL, PUBLICATION_EFFECTS_SQL } from '../core/engine-sql/persistence-journal.ts';
import { COMPLETE_EFFECT_SQL, EFFECT_GUARD_BRAIN_SQL, EFFECT_GUARD_WORKTREE_SQL } from '../core/engine-sql/persistence-effect-worker.ts';
import { EFFECT_TRANSACTION_LIMITS_SQL } from '../core/engine-sql/remote-links.ts';
import { persistenceDeclarationStatement } from '../core/engine-sql/persistence-declaration.ts';
import { EFFECT_CLAIM_ROW_LOCK_SQL } from '../core/engine-sql/embedding-install.ts';
import { renderFragment } from '../core/engine-sql/fragment.ts';
import { sealImportedPageStatement } from '../core/engine-sql/write-guards.ts';

/** How long the preimage read may hold a sampled write. */
export const PREIMAGE_TIMEOUT_MS = 2_000;
/** Largest line one sample may send. */
const MAX_SAMPLE_BYTES = 512 * 1024;

export interface WriteSamplerOptions {
  /** Share of writes sampled, 0..1 (the state file's `sample_rate`). */
  rate: number;
  random?: () => number;
  /** The supervisor's `send`: false when the line was not accepted (the sample is then unobserved). `token`: the sample was reserved (`reserve`), so its line is not counted again, and a refusal leaves it owed. */
  send: (line: string, token?: number) => boolean;
  /** Reserves a Postgres capture sample at sampling time (supervisor.ts `reserve`, B1 item 11): it is owed from then, so a crash before its line is booked lost, never silently missing. Null: not reserved. */
  reserve?: () => number | null;
  /** A reserved sample whose line will never be sent (supervisor.ts `release`): it stays owed. */
  release?: (token: number) => void;
  /** The serving process's count of writes that can change a compared row (follower.pageLinkWrites): a move beyond the sampled write's own marks the sample `moved`. Only an in-transaction putPage with a completed data fence and a pre-commit pin of its page is exempt from it (see `readBackAndSend`). */
  generation?: () => number | undefined;
  /** The serving process's count of writes that can change a compared chunk, tag or alias row (follower.familyWrites): it decides `moved` for a family sample (write-families.ts). Unset: `generation`. */
  familyGeneration?: () => number | undefined;
  active: () => boolean;
  /** Records a sample that will never reach the child (`send_shed`, `readback_abandoned`) for the child to count uncomparable; false when it could not be recorded, and the count then rides on the next accepted line. */
  lost?: (reason: string, n?: number) => boolean;
  /** Makes `n` samples the sampler could not send owed in the serving process's durable record (supervisor.ts `owe`), so the worker books them and status cannot read measured past them; false when it could not (no running worker), and they then wait in the sampler as a refused send's do. */
  owe?: (n: number) => boolean;
  /** Makes `n` samples whose count `lost` could not write down owed in a kept record (supervisor.ts `oweRefused`: with or without a running worker), so none lives only in this sampler's memory; false when it could not, and they then stay in `unsaid`. */
  refuse?: (n: number) => boolean;
  /** How long the preimage read may hold a write; default PREIMAGE_TIMEOUT_MS (a seam for tests). */
  preimageTimeoutMs?: number;
}
/** What the sampler keeps of one outermost transaction (wrapper.ts hands it to every engine proxy of it): the writes it makes, in order, and the putPage samples it took. */
export interface TxScope {
  /** The transaction's statement hold (statement-hold.ts): closed while a sampled write reads its preimage on the transaction's connection, so every statement sent on the transaction meanwhile waits, in order, and is sent when it opens. */
  hold: StatementHold;
  /** Member calls on the transaction that have started and not yet settled, queued ones included (the wrapper counts them). */
  inflight: number;
  /** Member calls the wrapper let run (the follow lane did not hold them) that have not settled yet, in the order they ran. `callback`: the call took a function (a nested transaction, a bounded read): a sampled write made while one runs is not compared (`in_transaction_busy`), since its preimage savepoint could wait behind that call's own. A sampled write's preimage read is one too (`shadow-sample`): the transaction's end waits for it. */
  running: Set<{ name: string; callback: boolean; done: Promise<void> }>;
  /** A member that may write is about to run, inside the nested transactions `path` names (none: the outermost). */
  /** For a chunk, tag or alias write, the entry it logged: the wrapper sets `failed` when the call throws or rejects, so the commit judges it as a write that did not happen. */
  note(name: string, args: unknown[], path?: number[]): { failed?: boolean } | void;
  /** A nested transaction (savepoint) opened: its id. */
  open(): number;
  /** The nested transaction `id` rolled back: the writes it noted are not in the final state, so they are forgotten. */
  drop(id: number): void;
  /** The transaction's callback is done and the commit is next, still inside the transaction: each sampled page write pins its page as the transaction will commit it (the revision and the compared fields, after every later write of the transaction), read on `tx`, the transaction's own connection. Never throws. */
  beforeCommit(tx: BrainEngine): Promise<void>;
  /** The transaction committed: the samples are judged against the writes it made, read back and sent. A rolled-back transaction never calls this. */
  commit(): void;
  /** The outermost transaction rolled back (its callback or its COMMIT failed): its samples are `rolled_back`. Only a capture scope has it. */
  rollback?(): void;
  /** A Postgres capture scope (captureScope): the wrapper adds nothing to its transaction (no call count, no drain, no beforeCommit), and the sampler reads it from the write capture after the commit. */
  capture?: boolean;
  /** The transaction ended without committing: its samples are dropped and no longer waited for. Only a PGLite scope has it. */
  release?(): void;
  /** The transaction ends while calls it started are still running (the wrapper's drain gave up waiting): every sample whose write has not finished is uncomparable with `reason`. */
  unsettled(reason: string): void;
}
/** What a sampler lets its parent wait for and abandon: its own read-backs and its forks'. */
interface Peer { idle(): Promise<unknown>; busy(): boolean; abandon(): void }
export interface WriteSampler {
  wrap(name: string, fn: Function, ctx: { engine: any; inTransaction: boolean; mayWrite: (name: string, args: unknown[]) => boolean; scope?: TxScope; nested?: boolean; /** The nested transactions the call runs in (TxWrites.path). */ path?: number[] }): Function;
  /** True when this sampler samples any write (a rate above zero). */
  samples(): boolean;
  /** True when the wrapper must run `engine`'s members on a held facade (statement-hold.ts): a sampling sampler on PGLite. Postgres writes are never held. */
  holds(engine: BrainEngine): boolean;
  /** Starts the write-capture reader of a Postgres primary (pg-capture.ts), shared with every fork; nothing on PGLite. Never rejects. */
  prepare(engine: BrainEngine): Promise<void>;
  /** The scope of an outermost Postgres transaction on `engine` (a capture scope), or undefined: on PGLite, or with nothing sampled. */
  captureScope?(engine: BrainEngine, opts?: { followed?: boolean }): TxScope | undefined;
  /** The scope of an outermost transaction opened on `engine`. `followed` false: the transaction's writes are not published to the follower (the warm single-write lane), so they do not move the write counter. */
  scope(engine: BrainEngine, opts?: { followed?: boolean }): TxScope;
  /** At disconnect: waits up to `ms` for the read-backs still running; any left are counted `readback_abandoned` and send nothing later. */
  settle(ms: number): Promise<void>;
  /** A sampler with the same options and read-backs of its own, for a worker engine of the same brain (it settles when that worker disconnects); losses it could not record are shared with this one, so none is left behind when the worker goes. */
  fork(): WriteSampler;
}

type Row = Record<string, string | null>;
const strings = (rows: Row[], key: string): string[] => [...new Set(rows.map((r) => r[key]).filter((v): v is string => typeof v === 'string'))];

/**
 * The rows of the pages `targets` name, the links among them (all links touching them, for a delete or a link removal) and the pages and sources those need. Throws `preimage_too_large`.
 * `fence`: the data fence's re-read, whose `targets` are every page the copy holds: it reads only the links among them, never every link touching them, so an unchanged
 * link from a copied neighbour to a page the copy never held (soft-deleted, or one of hundreds) cannot fail it. The comparison reads no link outside the copy either.
 * `asOf`: a transaction id the write capture recorded (pg-capture.ts): the page, link, source and projection-job rows are read as they were just before that
 * transaction changed them (capture-hooks.ts `capturedFrom`), in a snapshot that sees it committed.
 */
export async function readPreimage(engine: BrainEngine, op: string, targets: PageRef[], signal: { aborted: boolean } = { aborted: false }, within?: BrainEngine, softDeleted: ReadonlySet<string> = new Set(), fence = false, deadline?: number, asOf?: string): Promise<PreImage> {
  // The caller's deadline cannot stop a transaction that is queued or running, so each step looks at `signal` first: an abandoned read ends at its next
  // statement (and releases the connection a primary write waits behind) instead of finishing its work.
  // `deadline` (a time in ms): past it the read ends at its next statement, and on Postgres each statement is bounded by what is left of it, so a read a lock holds
  // back ends by the deadline (a held write's statements wait for it: statement-hold.ts).
  const live = (): void => {
    if (signal.aborted) throw new Error('preimage_aborted');
    if (deadline !== undefined && Date.now() >= deadline) throw new Error('preimage_timeout');
  };
  live();
  const postgres = hasCapability(engine, 'postgres_admin');
  const before = asOf === undefined ? undefined : capturedFrom(asOf); // the rows as they were just before transaction `asOf` (the write capture)
  const read = async (on: BrainEngine): Promise<PreImage> => {
    live();
    const tx = postgres && deadline !== undefined ? boundedBy(on, deadline) : on;
    const query = digestQuery(tx);
    if (!within) await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'); // the first statement fixes the snapshot, as in the seed
    live(); await query(DIGEST_SESSION_SETTINGS);
    live(); if (postgres && deadline === undefined) await query(`SET LOCAL statement_timeout = ${PREIMAGE_TIMEOUT_MS}`); // the wait below only abandons a read: this stops it
    const rowsOf = async (relation: string, where: string, params: unknown[], limit: number): Promise<Row[]> => {
      live();
      const read = await relationRead(tx, relation, ['id'], [], before); live(); // the catalog read above is a statement too
      const rows = await tx.executeRaw<Record<string, string | null>>(`/* shadow write preimage */ ${read.select} WHERE ${where} LIMIT ${limit + 1}`, params);
      if (rows.length > limit) throw new Error('preimage_too_large');
      return rows.map((r) => ({ ...Object.fromEntries(read.columns.map((c, i) => [c.name, r[`c${i}`] ?? null])), k0: r.k0 ?? null }));
    };
    const pages = await rowsOf('pages', '(t.source_id::text, t.slug::text) IN (SELECT * FROM unnest($1::text[], $2::text[]))', [targets.map((t) => t.source), targets.map((t) => t.slug)], MAX_PRE_PAGES);
    const ids = pages.map((p) => p.k0!);
    // A deleted page also clears itself as the origin of links between other pages (links.origin_page_id ON DELETE SET NULL): those links are read too.
    const touching = op === 'deletePage' ? 't.from_page_id::text = ANY($1::text[]) OR t.to_page_id::text = ANY($1::text[]) OR t.origin_page_id::text = ANY($1::text[])'
      : `t.from_page_id::text = ANY($1::text[]) ${op === 'removeLinksByPagesAndSource' ? 'OR' : 'AND'} t.to_page_id::text = ANY($1::text[])`;
    const links = ids.length ? await rowsOf('links', fence ? 't.from_page_id::text = ANY($1::text[]) AND t.to_page_id::text = ANY($1::text[])' : touching, [ids], MAX_PRE_LINKS) : [];
    const more = strings(links, 'from_page_id').concat(strings(links, 'to_page_id'), strings(links, 'origin_page_id')).filter((id) => !ids.includes(id));
    if (more.length) pages.push(...await rowsOf('pages', 't.id::text = ANY($1::text[])', [[...new Set(more)]], MAX_PRE_PAGES));
    if (pages.length > MAX_PRE_PAGES) throw new Error('preimage_too_large');
    // The links between every copied page, not only those touching the targets: the read-back and the data fence read links among all of them, so a link
    // between two neighbours left out of the copy would read as a difference or a move. A page such a link names as its origin is copied too, and so on.
    for (let known = new Set(ids); pages.length > known.size;) {
      known = new Set(pages.map((p) => p.k0!));
      const seen = new Set(links.map((l) => l.k0));
      const extra = (await rowsOf('links', 't.from_page_id::text = ANY($1::text[]) AND t.to_page_id::text = ANY($1::text[])', [[...known]], MAX_PRE_LINKS)).filter((l) => !seen.has(l.k0));
      links.push(...extra);
      if (links.length > MAX_PRE_LINKS) throw new Error('preimage_too_large');
      const origins = [...new Set(strings(extra, 'origin_page_id'))].filter((id) => !known.has(id));
      if (origins.length) pages.push(...await rowsOf('pages', 't.id::text = ANY($1::text[])', [origins], MAX_PRE_PAGES));
      if (pages.length > MAX_PRE_PAGES) throw new Error('preimage_too_large');
    }
    // Not comparable, and said before anything is copied further: a soft-deleted page hides its links from the typed read on both engines, and a withdrawn
    // or purged fact changes the body the primary serves (page-state/snapshot.ts) by an overlay the scratch store does not have.
    // `softDeleted` names the pages the write itself soft-deletes: the data fence reads them again afterwards, and they are hidden by then because the write hid them.
    if (pages.some((p) => p.deleted_at && !softDeleted.has(`${p.source_id}\0${p.slug}`))) throw new Error('soft_deleted_page');
    live();
    const [overlay] = await tx.executeRaw<{ n: string }>(`/* shadow write preimage */ SELECT (SELECT count(*) FROM fact_withdrawals WHERE source_id = ANY($1::text[]) AND (subject = '*' OR subject = ANY($2::text[])))
      + (SELECT count(*) FROM fact_purges WHERE source_id = ANY($1::text[]) AND (subject = '*' OR subject = ANY($2::text[]))) AS n`, [[...strings(pages, 'source_id'), ...targets.map((t) => t.source)], [...strings(pages, 'slug'), ...targets.map((t) => t.slug)]]); // a target not there yet counts too
    if (Number(overlay?.n ?? 0) > 0) throw new Error('fact_overlay');
    const named = [...new Set([...strings(pages, 'source_id'), ...targets.map((t) => t.source)])].filter((id) => id !== 'default'); // a page not there yet still needs its source in the scratch store
    const sources = named.length ? await rowsOf('sources', 't.id::text = ANY($1::text[])', [named], MAX_PRE_PAGES) : [];
    const bare = (rows: Row[]): Row[] => rows.map(({ k0: _key, ...rest }) => rest);
    return { sources: bare(sources), pages: bare(pages), links: bare(links) };
  };
  try {
    return await (within ? inSavepoint(within, read) : engine.transaction(read, { readOnly: true }));
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === '57014') throw new Error('preimage_timeout'); // statement_timeout ended it
    throw error;
  }
}

/**
 * `tx` with each `executeRaw` led by `SET LOCAL statement_timeout` to what is left until `deadline`, sent in the same pipeline (not awaited between them), so no
 * statement of the read runs past the deadline.
 */
function boundedBy(tx: BrainEngine, deadline: number): BrainEngine {
  const timed = Object.create(tx) as BrainEngine;
  Object.defineProperty(timed, 'executeRaw', {
    value: <T>(sql: string, params?: unknown[]): Promise<T[]> => {
      const set = tx.executeRaw(`SET LOCAL statement_timeout = ${Math.max(1, Math.ceil(deadline - Date.now()))}`);
      const rows = tx.executeRaw<T>(sql, params as never);
      return Promise.all([set, rows]).then(([, out]) => out);
    },
  });
  return timed;
}

/**
 * Runs a read inside a savepoint of a transaction the caller is running (`within`, a sampled write's own): the transaction's own nested transaction, so a statement
 * that fails here is undone with the savepoint (the driver would otherwise fail the whole transaction at its end), and the savepoint is always rolled back, so the
 * session settings the read sets leave nothing behind. The caller waits for it (each statement is bound by the 2 s timeout on Postgres): a write sent while the savepoint
 * is open could be rolled back with it.
 */
export async function inSavepoint<T>(within: BrainEngine, read: (tx: BrainEngine) => Promise<T>): Promise<T> {
  const undo = new Error('shadow_preimage_done'); let out: { value: T } | undefined;
  try { await within.transaction(async (tx) => { out = { value: await read(tx) }; throw undo; }); } catch (error) { if (error !== undo) throw error; }
  return out!.value;
}

/**
 * The data fence's verdict: `moved` when it finds the rows moved, `failed` when it cannot be read (never a quiet pass), else `clear`. The copied pages and links are read again and compared, and putPage's
 * revision must be the one read back: the revision the write returned, or (a sample whose transaction wrote the page again, so the tags trigger rewrote it) the one the page was about to commit with.
 */
async function fenced(engine: BrainEngine, op: string, args: unknown[], targets: PageRef[], pre: PreImage, result: unknown, back: { pages: unknown[] }, committedRevision?: string): Promise<'clear' | 'moved' | 'failed'> {
  try {
    if (op === 'putPage') {
      const wrote = committedRevision ?? (result as { knowledge_revision?: unknown } | null)?.knowledge_revision;
      if (typeof wrote !== 'string' || (back.pages[0] as { knowledge_revision?: unknown } | null)?.knowledge_revision !== wrote) return 'moved';
    }
    // Only a soft delete hides its own pages by itself: for any other write a page found soft-deleted afterwards was hidden by another writer, and the re-read refuses it (the sample is then moved).
    const own = SOFT_DELETE_WRITES.has(op) ? new Set(footprint(op, args, targets).pages.map((r) => `${r.source}\0${r.slug}`)) : new Set<string>();
    const again = await readPreimage(engine, op, [...targets, ...pre.pages.map((p) => ({ source: p.source_id ?? 'default', slug: p.slug ?? '' }))], undefined, undefined, own, true);
    return movedOutsideFootprint(op, args, pre, again, targets) ? 'moved' : 'clear';
  } catch { return 'failed'; }
}

const SOFT_DELETE_WRITES: ReadonlySet<string> = new Set(['softDeletePage', 'softDeletePages']);

/** The options the Rust putPage takes (store-members/pages.ts `takeOptions`; `inline` it ignores). The whole options object is sent with the write, and any other key (`contextualRetrieval`, which the store refuses) is one the replay does not carry: the sample is uncomparable. */
export const PUT_PAGE_OPTIONS: ReadonlySet<string> = new Set(['sourceId', 'allowEmptyOverwrite', 'expectedRevision', 'force', 'inline', 'contextualRetrieval']);
const knownOptions = (name: string, args: unknown[]): boolean => name !== 'putPage' || Object.keys((args[2] as object | undefined) ?? {}).every((k) => PUT_PAGE_OPTIONS.has(k));
const STAMP = 'updatePageContextualRetrievalState'; // changes a compared page column (contextual_retrieval_mode) after the page write: the replay runs the same call (WriteEvent.then)
/** Writes after a sampled putPage in its transaction that leave the compared page row and links as the write made them (chunks are not compared). */
const LATER_WRITES: ReadonlySet<string> = new Set(['upsertChunks', 'deleteChunks', 'deleteChunksExcept', 'moveChunkIndexes', 'setPageAliases', 'replaceDerivedAliases', 'pruneFrontmatterTags', 'addPageTagsById', 'writeTextProjectionSeal', STAMP]);
/**
 * Tables only the writer's own bookkeeping touches; nothing the comparison reads. A raw write is benign when every table it writes is one of these. `timeline_entries`, `takes`
 * and `content_chunks` are not compared, nor is `wanted_links` (the links effect's rows for mention targets that do not exist yet): the read-back's getPage and getLinks never read it.
 */
const BOOKKEEPING: ReadonlySet<string> = new Set(['persistence_counters', 'persistence_effects', 'persistence_requests', 'op_checkpoints', 'write_gate_receipts', 'sources', 'timeline_entries', 'takes', 'content_chunks', 'page_projection_jobs', 'config', 'wanted_links']);
const squash = (sql: string): string => sql.replace(/\s+/g, ' ').trim();
/** The raw page updates a sync or put_page makes after the page write, matched by their exact text (whitespace aside): the unbound-origin clear, the chunker and text seal, and the chunker-version stamp. Any other text, drifted or new, is an ordinary write. */
const AFTER_PAGE_WRITE: ReadonlySet<string> = new Set([
  squash("UPDATE pages SET database_only_reason=NULL WHERE source_id=$1 AND slug=$2 AND database_only_reason='unbound_source'"),
  squash(`UPDATE pages SET chunker_version=$5,
    text_projection_revision=CASE WHEN knowledge_revision=$4::uuid THEN knowledge_revision ELSE text_projection_revision END,
    search_vector=CASE WHEN knowledge_revision=$4::uuid THEN ${pageSearchVectorSql('title', '$3')} ELSE search_vector END
    WHERE source_id=$1 AND slug=$2 RETURNING id`),
  squash('UPDATE pages SET chunker_version=$3 WHERE source_id=$1 AND slug=$2'),
]);
function rawKind(args: unknown[]): 'bookkeeping' | 'seal' | undefined {
  const sql = args[0];
  if (typeof sql !== 'string') return undefined;
  if (AFTER_PAGE_WRITE.has(squash(sql))) return 'seal';
  if (PURE_LOCK.test(sql)) return 'bookkeeping'; // one table lock and nothing else changes no row; a batch that holds more goes through the table check below, whole
  try { const writes = sqlWrites(sql); return writes.length > 0 && writes.every((w) => w.kind === 'relation' && BOOKKEEPING.has(w.relation)) ? 'bookkeeping' : undefined; } catch { return undefined; }
}
/**
 * True when every statement is read-only or writes only bookkeeping tables (the raw rule above) and, unless `readOnly` allows none, at least one writes; a statement the parser
 * cannot read, or one that writes any other table, makes it false. A read-only statement here takes locks or sets transaction-local settings (the typed members below).
 */
export function bookkeepingStatements(sqls: readonly string[], readOnly = false): boolean {
  let wrote = false;
  for (const sql of sqls) {
    let writes; try { writes = sqlWrites(sql); } catch { return false; }
    if (writes.some((w) => w.kind !== 'relation' || !BOOKKEEPING.has(w.relation))) return false;
    if (writes.length) wrote = true;
  }
  return wrote || readOnly;
}
/**
 * Typed journal members and every statement each one sends (engine-sql/persistence-journal.ts): the counter rows' create-and-lock before a journaled page write, and the
 * request's completion after it, and the publication's effects insert (insertPublicationEffects, which writes only persistence_effects: judged bookkeeping by its statement text,
 * pinned by test/helpers/shadow-write-compare-scenarios.ts; a change that makes it write another table drops it back to an ordinary write). They were raw statements the rule above judged bookkeeping; as members their text is hidden from rawKind, so each is judged here by the
 * same rule on the statements it sends. A member whose statements stop passing that rule is an ordinary write again. (upsertWriteGateReceipt is not listed: it stays an
 * ordinary write, which fails closed.)
 */
export const JOURNAL_MEMBER_STATEMENTS: ReadonlyMap<string, readonly string[]> = new Map([
  ['lockPersistenceCounters', [ENSURE_COUNTERS_SQL, LOCK_COUNTERS_SQL]],
  ['completeWriteRow', [COMPLETE_WRITE_SQL, COMPLETE_WRITE_PURGE_PROBE_SQL]],
  // The publication's effects insert (persistence_effects only): a raw statement the rule judged bookkeeping until the journal moved onto this member.
  ['insertPublicationEffects', [PUBLICATION_EFFECTS_SQL]],
  // The links effect's own transaction around its addLinksBatch (persistence/effect-links.ts): the effect row's completion (persistence_effects only) and the members that
  // only lock rows or set transaction-local settings (EFFECT_LOCK_MEMBERS: their statements write nothing).
  ['completeEffectRow', [COMPLETE_EFFECT_SQL]],
  ['setEffectTransactionLimits', [EFFECT_TRANSACTION_LIMITS_SQL]],
  ['declarePersistence', [persistenceDeclarationStatement().sql, persistenceDeclarationStatement({ lockTimeout: '1s', statementTimeout: '1s' }).sql, persistenceDeclarationStatement({ lockTimeout: '1s', statementTimeout: '1s', idleInTransaction: '1s' }).sql]],
  ['lockEffectGuard', [EFFECT_GUARD_BRAIN_SQL, EFFECT_GUARD_WORKTREE_SQL]],
  ['lockEffectClaimRow', [EFFECT_CLAIM_ROW_LOCK_SQL]],
]);
/** The members above whose statements only lock rows or set transaction-local settings: judged by the same rule with no write required. */
export const EFFECT_LOCK_MEMBERS: ReadonlySet<string> = new Set(['setEffectTransactionLimits', 'declarePersistence', 'lockEffectGuard', 'lockEffectClaimRow']);
/** The closing text seal of an imported page (engine-sql/write-guards.ts sealImportedPage): the statement AFTER_PAGE_WRITE matched by text while it was raw, pinned by test/shadow-follow-producer.test.ts. */
const SEAL_MEMBER = 'sealImportedPage';
const BOOKKEEPING_MEMBERS: ReadonlySet<string> = new Set([...JOURNAL_MEMBER_STATEMENTS].filter(([name, sqls]) => bookkeepingStatements(sqls, EFFECT_LOCK_MEMBERS.has(name))).map(([name]) => name));
/**
 * True for a typed journal member above whose statements pass the bookkeeping rule. The follower reports these members as unmapped writes, and its
 * page/link write count (follower.ts `pageLinkWrites`, this sampler's `generation`) skips a batch only when it holds no page or link item and every invalid item is
 * `unmapped_write:<member>` for one of these members: the effect worker's next claim or a receipt true-up committing during a sample's read-back is not another writer.
 */
export const bookkeepingMember = (name: string): boolean => BOOKKEEPING_MEMBERS.has(name);
/** The statements of each typed member outside the write map whose text is known: the journal members above and the closing text seal. Only the family a sample is named under reads them. */
const MEMBER_STATEMENTS: ReadonlyMap<string, readonly string[]> = new Map([
  ...JOURNAL_MEMBER_STATEMENTS,
  [SEAL_MEMBER, [renderFragment(sealImportedPageStatement('', { sourceId: '', revision: null, timelineText: '', chunkerVersion: 0 })).text]],
]);
/** What a sampled write sends, for naming its family (write-compare.ts `writeFamily`): a raw member's SQL text, or a typed member's known statements. */
export function sampledStatements(name: string, args: unknown[]): readonly string[] | undefined {
  if (memberKind(name) === 'raw') return typeof args[0] === 'string' ? [args[0]] : undefined;
  return MEMBER_STATEMENTS.get(name);
}
/** The key of a write whose arguments the shadow cannot read as plain data (a getter, a Proxy): never read, and judged as the same page as any sample (fails closed). */
const UNREADABLE_KEY = '\0unreadable';
/** The page a write names, read as plain data only (plainArgs first: a getter in the caller's arguments is never run). */
const pageKey = (name: string, args: unknown[]): string => {
  try {
    if (!plainArgs(args)) return UNREADABLE_KEY;
    const r = pageRefs(name === STAMP ? 'putPage' : name, name === STAMP ? [args[0], undefined, { sourceId: args[1] }] : args)[0];
    return r ? `${r.source}\0${r.slug}` : '';
  } catch { return UNREADABLE_KEY; }
};

/** The target page as the transaction commits it (beforeCommit): its revision, and its compared fields as `readBackText` writes them. */
interface Pin { revision: string; text: string }
/** `fam`: a chunk, tag or alias sample (write-families.ts), judged by `familyJudge` against its preimage `famPre`. */
export interface TxSample { at: number; key: string; op: string; bad?: string; pin?: Pin; fam?: string; famPre?: FamilyPre; read?: (then: unknown[][]) => void; held?: { abandoned: boolean }; free?: () => void }
/** `famBytes`: the family preimage bytes and the kept family write arguments the scope holds until its commit (MAX_FAMILY_SCOPE_BYTES). */
export interface Scope extends TxScope { root: BrainEngine; followed: boolean; log: Array<FamilyLogEntry & { path: number[]; kind?: 'bookkeeping' | 'seal' }>; samples: TxSample[]; nested: number; famBytes: number }

const PREIMAGE_REASONS: ReadonlySet<string> = new Set(['preimage_too_large', 'preimage_timeout', 'soft_deleted_page', 'fact_overlay', 'target_unresolved', 'temporal_state']);
/** The reason a sample is not compared, from what its preimage step threw. */
const reasonOf = (error: unknown): string => { const why = (error as Error | null)?.message; return why && PREIMAGE_REASONS.has(why) ? why : 'preimage_unreadable'; };
const isThenable = (value: unknown): value is Promise<unknown> => !!value && typeof (value as { then?: unknown }).then === 'function';

/**
 * The pages a sampled write touches, exactly, or a throw (`target_unresolved`): the pages its arguments name, or for a write that names them by id (ID_TARGET_WRITES) the live pages of that source
 * the ids belong to, every one of them. A write whose pages cannot be named is never replayed: it would read back nothing from both sides and match.
 */
async function targetsOf(engine: BrainEngine, op: string, args: unknown[]): Promise<PageRef[]> {
  if (!ID_TARGET_WRITES.has(op)) { const named = pageRefs(op, args); if (!named.length) throw new Error('target_unresolved'); return named; }
  const { sourceId, ids } = (args[0] ?? {}) as { sourceId?: unknown; ids?: unknown };
  const wanted = Array.isArray(ids) ? [...new Set(ids)] : [];
  if (typeof sourceId !== 'string' || !sourceId || !wanted.length || !wanted.every((id) => Number.isInteger(id))) throw new Error('target_unresolved');
  if (wanted.length > MAX_PRE_PAGES) throw new Error('preimage_too_large');
  // Bounded like the preimage read: the caller's deadline only stops waiting, so on Postgres the database ends the lookup itself (a lock held by a migration would otherwise keep a pool connection).
  const rows = await engine.transaction(async (tx) => {
    if (hasCapability(engine, 'postgres_admin')) await digestQuery(tx)(`SET LOCAL statement_timeout = ${PREIMAGE_TIMEOUT_MS}`);
    return tx.executeRaw<{ source_id: string; slug: string }>('/* shadow write targets */ SELECT source_id::text AS source_id, slug::text AS slug FROM pages WHERE source_id = $1 AND id = ANY($2::int[]) AND deleted_at IS NULL', [sourceId, wanted]);
  }, { readOnly: true });
  if (rows.length !== wanted.length) throw new Error('target_unresolved');
  return rows.map((r) => ({ source: r.source_id, slug: r.slug }));
}

/** The primary's read of the three comparison columns, in the text form the scratch store is read in (`links_extracted_at` as microseconds since the epoch). */
export const readStateColumns = (engine: BrainEngine): StateColumnsRead => async (refs) => engine.executeRaw<Record<string, string | null>>(
  `/* shadow write state */ SELECT source_id::text AS source_id, slug::text AS slug, (extract(epoch FROM links_extracted_at) * 1000000)::bigint::text AS links_extracted_at,
    links_attendance_blocked_revision::text AS links_attendance_blocked_revision, embedding_signature::text AS embedding_signature
    FROM pages WHERE (source_id::text, slug::text) IN (SELECT * FROM unnest($1::text[], $2::text[]))`, [refs.map((r) => r.source), refs.map((r) => r.slug)]);

/**
 * The primary's read of the links among the read-back's pages, in the shape `getLinks` returns (its source-scoped arm: both ends live, the origin live or none), in one statement bounded to MAX_PRE_LINKS + 1
 * rows: one sampled write never makes the serving process read a page's whole link list (a hub's thousands), only the links the comparison reads. More than MAX_PRE_LINKS throws, and the sample is `readback_failed`.
 */
export const readLinksAmong = (engine: BrainEngine): LinksAmongRead => async (refs) => {
  const sources = refs.map((r) => r.source); const slugs = refs.map((r) => r.slug);
  const rows = await engine.executeRaw<Record<string, unknown>>(
    `/* shadow write links */ SELECT f.slug AS from_slug, f.source_id AS from_source_id, t.slug AS to_slug, t.source_id AS to_source_id, l.link_type, l.context, l.link_source,
      o.slug AS origin_slug, o.source_id AS origin_source_id, l.origin_field
      FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id LEFT JOIN pages o ON o.id = l.origin_page_id
      WHERE (f.source_id::text, f.slug::text) IN (SELECT * FROM unnest($1::text[], $2::text[])) AND (t.source_id::text, t.slug::text) IN (SELECT * FROM unnest($1::text[], $2::text[]))
        AND f.deleted_at IS NULL AND t.deleted_at IS NULL AND (l.origin_page_id IS NULL OR EXISTS (SELECT 1 FROM pages lo WHERE lo.id = l.origin_page_id AND lo.deleted_at IS NULL))
      ORDER BY l.id LIMIT ${MAX_PRE_LINKS + 1}`, [sources, slugs]);
  if (rows.length > MAX_PRE_LINKS) throw new Error('readback_too_large');
  return rows;
};

/**
 * The read-back of a sampled write on the primary, after it returns: on Postgres in one read-only REPEATABLE READ transaction (its statements see one snapshot, so a
 * page's body and its state columns, read by two statements, never come from two commits), with the links read bounded (readLinksAmong). The database ends each
 * statement at PREIMAGE_TIMEOUT_MS (`statement_timeout` is per statement), so a lock a migration holds cannot keep one read waiting longer. The whole read-back is not
 * bounded: up to MAX_PRE_PAGES page reads, the state columns read and the links read run in turn on the one connection, which the read-back keeps until it ends
 * (named loss, outside-voice p14 finding 7; a deadline for the whole read-back is a follow-up).
 */
export const boundedReadBack = (engine: BrainEngine, op: string, targets: PageRef[], set: PageRef[]): Promise<{ pages: unknown[]; links: unknown[] }> => {
  const read = (on: BrainEngine) => readBack(on, targets, set, readStateColumns(on), { op, links: readLinksAmong(on) });
  // Only Postgres has other connections a lock can hold this read behind (an embedded brain has one, and samples no writes in production).
  if (!hasCapability(engine, 'postgres_admin')) return read(engine);
  return engine.transaction(async (tx) => {
    await digestQuery(tx)('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'); // the first statement: the snapshot is taken at the first read after it
    await digestQuery(tx)(`SET LOCAL statement_timeout = ${PREIMAGE_TIMEOUT_MS}`);
    return read(tx);
  }, { readOnly: true });
};

const timeout = <T>(promise: Promise<T>, ms: number, onTimeout: () => void): Promise<T> => new Promise((resolve, reject) => {
  const timer = setTimeout(() => { onTimeout(); reject(new Error('preimage_timeout')); }, ms);
  promise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
});

/**
 * Why a sample cannot be compared given the writes its transaction made, or null. A putPage: an earlier write to anything the comparison reads (a version row is not read),
 * a later one that is not a chunk write, or another putPage of the same page. A link write or a page delete: any other write of the transaction but a version row and the
 * writer's own bookkeeping (locks, the effect journal), since its read-back reads the pages it names and every link among them.
 */
function judge(sc: Pick<Scope, 'log'>, s: Pick<TxSample, 'at' | 'key' | 'op'>): string | null {
  const page = s.op === 'putPage';
  for (const [i, w] of sc.log.entries()) {
    if (i === s.at || w.name === 'createVersion' || w.kind === 'bookkeeping') continue;
    if (page && ((i > s.at && w.kind === 'seal') || (w.name === 'putPage' && w.key !== s.key && w.key !== UNREADABLE_KEY) || (i > s.at && LATER_WRITES.has(w.name)))) continue;
    return page && w.name === 'putPage' ? 'in_transaction_same_page' : i < s.at ? 'in_transaction_prior_write' : 'in_transaction_later_write';
  }
  return null;
}

/** What the primary write returned, as the sample compares it, read when it returns: its caller holds the result next and may change it (a slug popped off the list). */
type Kept = { said: { affected?: number; returned?: unknown }; revision?: unknown };
const keep = (name: string, result: unknown): Kept | undefined => {
  try { return { said: writeReturn(name, result), revision: name === 'putPage' ? (result as { knowledge_revision?: unknown } | null | undefined)?.knowledge_revision : undefined }; } catch { return undefined; } // the shadow never fails a write
};

let transactionWritesSampled = false;
/** Tests only: lifts the `in_transaction` rule, so a write made in a transaction is sampled again (the wrapper opens a sampler scope for it); nothing in src/ calls it. */
export function sampleTransactionWritesForTests(on: boolean): void { transactionWritesSampled = on; }
/** Whether the wrapper opens a sampler scope in a transaction: only once that setter has turned it on. */
export const transactionWritesSampledForTests = (): boolean => transactionWritesSampled;
/** What a sampler and its forks share: the write-capture reader of their Postgres primary (pg-capture.ts), made by `prepare`, and what their Postgres samples hold until they are handed to it. */
export interface SamplerShared { reader?: CaptureReader; held?: { samples: number; bytes: number } }
/** Most Postgres samples, and most bytes of their arguments, the sampler and its forks hold before the reader queues them (a transaction's are held until it ends): past either, a sample is `capture_queue_full` and keeps nothing. */
const HELD_SAMPLES = 256;
const HELD_BYTES = 64 * 1024 * 1024;
/** Most writes a transaction's capture scope tracks (its log and its samples): past it, the scope stops tracking the transaction, books every sample it holds and each later one `capture_queue_full`, and keeps nothing, so a long import cannot grow it without limit (lane-owner ruling EMBER-pgcapture-10801:0829-PST). */
const TX_TRACKED_WRITES = 4 * HELD_SAMPLES;
/** Whether `engine` is a Postgres brain (its writes go through the write capture); one whose capabilities cannot be read is never held either. */
const onPostgres = (engine: unknown): boolean => {
  try { return hasCapability(engine as BrainEngine, 'postgres_admin'); } catch { return true; } // silent-read-ok: an engine whose capabilities cannot be read is never held
};
const CAPTURE_READS: CaptureReads = { readPreimage, readStateColumns, readLinksAmong, reasonOf };
/** The reserve of a sampler with no reservation hook (tests): no sample is reserved, and none is booked lost for it. */
const NO_RESERVE = (): undefined => undefined;
/** A sampled write of a capture scope, as the scope keeps it until the transaction ends. */
interface CaptureSample { at: number; fam?: string; key: string; op: string; path: number[]; bad?: string; seen?: unknown[]; encoded?: unknown[]; bytes: number; token?: number; held?: number; outcome?: Promise<{ failed: boolean; kept?: Kept; changed: boolean }> }
interface CaptureScope extends TxScope { capture: true; root: BrainEngine; log: Scope['log']; samples: CaptureSample[]; famBytes: number; /** Past TX_TRACKED_WRITES: nothing of it is tracked any more. */ untracked?: boolean }
type Capture = (args: unknown[]) => { encoded: unknown[]; text: string; seen: unknown[] };
type Watch = (name: string, value: unknown, args: unknown[], text: string, held: () => boolean) => { outcome: Promise<{ failed: boolean; kept?: Kept; changed: boolean; bypassed: boolean }> };
/** What the capture paths use of their sampler. */
interface CaptureEnv { shared: SamplerShared; send: (event: WriteEvent, token?: number) => void; reserve: () => number | null | undefined; unreserved: () => void; track: (body: (alive: () => boolean) => Promise<void>, tokens?: number[], count?: number) => void; capture: Capture; watch: Watch; note: (sc: NoteScope) => TxScope['note'] }

/**
 * The Postgres paths of a sampler (the write capture). A sampled write runs when it is called, with its arguments as its caller passed them, exactly as with sampling
 * off: the sampler only takes the capture reader's latest mark and copies the arguments before it, and watches what the call returns. Off the request path, once the
 * call (or its transaction) has committed, the reader compares it from what the capture recorded (pg-capture.ts). Inside a transaction the sampler adds no statement,
 * no wait and no hold: the scope notes the writes, judges the samples at the commit as before, and hands the reader one job for the transaction.
 */
function captureSampling(env: CaptureEnv) {
  const { shared, send, track, capture, watch, reserve, unreserved } = env;
  const held = (shared.held ??= { samples: 0, bytes: 0 });
  /** Room for one more held sample (the bound is checked before its arguments are copied, so it is passed by at most one sample's encoding budget). */
  const room = (): boolean => held.samples < HELD_SAMPLES && held.bytes < HELD_BYTES;
  const hold = (bytes: number): number => { held.samples++; held.bytes += bytes; return bytes; };
  const unhold = (bytes: number | undefined): void => { if (bytes === undefined) return; held.samples--; held.bytes -= bytes; };
  const uncomparable = (op: string, reason: string, token?: number): void => send({ t: 'write', op, outcome: 'uncomparable', reason }, token);
  /** Why the outcome of a call already rules its sample out, or null. A write that is neither a putPage nor counts rows cannot name its transaction outside one (`capture_unowned`). */
  const ruledOut = (name: string, out: { failed: boolean; kept?: Kept; changed: boolean }, root: boolean): string | null =>
    out.failed ? 'primary_write_failed' : out.changed ? 'args_changed' : !out.kept ? 'readback_failed'
      : name !== 'putPage' && out.kept.said.affected === 0 ? 'zero_effect'
        : root && name !== 'putPage' && typeof out.kept.said.affected !== 'number' ? 'capture_unowned' : null;
  /** `tokens[i]`: the reservation of `job.items[i]` (none when it could not be reserved): each item's one event consumes it. */
  const run = (job: { mark: CaptureMark | undefined; startedAt: number; doneAt: number; inTransaction: boolean; items: CapturedWrite[]; bytes: number }, tokens: Array<number | undefined>, alive: () => boolean): Promise<void> => {
    const reader = shared.reader;
    if (!reader || !job.mark) { job.items.forEach((item, i) => { if (alive()) uncomparable(item.op, item.bad ?? 'capture_unbounded', tokens[i]); }); return Promise.resolve(); }
    return reader.run({ ...job, mark: job.mark }, CAPTURE_READS, (event, i) => { if (alive()) send(event, tokens[i]); });
  };
  const atRoot = (name: string, args: unknown[], call: () => unknown): unknown => {
    const mark = shared.reader?.mark(); // taken before anything of the write is sent: every transaction it does not see committed is "after the call" (conservative)
    const startedAt = performance.now();
    if (!room()) { uncomparable(name, 'capture_queue_full'); return call(); }
    let kept: ReturnType<Capture>;
    try { kept = capture(args); } catch (error) { uncomparable(name, reasonOf(error)); return call(); }
    if (!knownOptions(name, kept.seen)) { uncomparable(name, 'unknown_option'); return call(); }
    const reserved = reserve(); // owed from now, before the primary call sends anything (B1 item 11)
    if (reserved === null) { unreserved(); return call(); } // could not be owed: booked lost now, never left owed by nothing while its comparison runs
    const token = reserved;
    let value: unknown;
    try { value = call(); } catch (error) { uncomparable(name, 'primary_write_failed', token); throw error; }
    const bytes = hold(kept.text.length);
    const { outcome } = watch(name, value, args, kept.text, () => false);
    track(async (alive) => {
      try {
        const out = await outcome;
        const doneAt = performance.now();
        if (!alive()) return;
        const why = ruledOut(name, out, true);
        if (why) { uncomparable(name, why, token); return; }
        await run({ mark, startedAt, doneAt, inTransaction: false, items: [{ op: name, seen: kept.seen, encoded: kept.encoded, kept: out.kept! }], bytes: kept.text.length }, [token], alive);
      } finally { unhold(bytes); }
    }, token === undefined ? [] : [token]);
    return value;
  };
  const untrack = (sc: CaptureScope): void => { sc.untracked = true; for (const s of sc.samples) { unhold(s.held); uncomparable(s.op, 'capture_queue_full', s.token); } sc.samples = []; sc.log = []; };
  const inTransaction = (sc: CaptureScope, name: string, args: unknown[], path: number[], call: () => unknown): unknown => {
    if (!sc.untracked && sc.samples.length >= TX_TRACKED_WRITES) untrack(sc);
    if (sc.untracked) { uncomparable(name, 'capture_queue_full'); return call(); }
    const reserved = reserve(); // owed from now (B1 item 11)
    if (reserved === null) { unreserved(); return call(); } // could not be owed: booked lost now, and the scope keeps nothing of it
    const s: CaptureSample = { at: sc.log.length, key: '', op: name, path, bytes: 0, token: reserved }; // the wrapper notes the write (scope.note) just inside this call, at this index
    sc.samples.push(s);
    let text = '';
    try {
      if (!plainArgs(args)) s.bad = 'unreadable_args';
      else if (!room()) s.bad = 'capture_queue_full'; // its arguments are not copied: nothing of it is held until the commit
      else {
        const kept = capture(args);
        s.held = hold(kept.text.length);
        Object.assign(s, { key: pageKey(name, kept.seen), seen: kept.seen, encoded: kept.encoded, bytes: kept.text.length });
        text = kept.text;
        if (!knownOptions(name, kept.seen)) s.bad = 'unknown_option';
      }
    } catch (error) { s.bad ??= reasonOf(error); }
    let value: unknown;
    try { value = call(); } catch (error) { s.bad ??= 'primary_write_failed'; throw error; }
    if (s.seen && !sc.untracked) s.outcome = watch(name, value, args, text, () => false).outcome;
    return value;
  };
  const scope = (root: BrainEngine): CaptureScope => {
    const mark = shared.reader?.mark(); // the transaction's mark: taken when it opens, before any of its statements
    const startedAt = performance.now();
    const rolledBack = (list: CaptureSample[]): void => { for (const s of list) { unhold(s.held); uncomparable(s.op, 'rolled_back', s.token); } };
    const sc: CaptureScope = {
      capture: true, root, log: [], samples: [], famBytes: 0, hold: newHold(), inflight: 0, running: new Set(),
      note: (name, args, path) => { if (!sc.untracked && sc.log.length >= TX_TRACKED_WRITES) untrack(sc); return sc.untracked ? undefined : env.note(sc)(name, args, path); },
      open: (() => { let n = 0; return () => ++n; })(),
      drop: (id) => {
        rolledBack(sc.samples.filter((s) => s.path.includes(id)));
        sc.samples = sc.samples.filter((s) => !s.path.includes(id));
        for (let i = sc.log.length - 1; i >= 0; i--) if (sc.log[i]!.path.includes(id)) { sc.log.splice(i, 1); for (const s of sc.samples) if (s.at > i) s.at--; }
      },
      rollback: () => { rolledBack(sc.samples); sc.samples = []; },
      beforeCommit: async () => undefined,
      unsettled: () => undefined,
      commit: () => {
        const taken = sc.samples.map((s) => ({ s, bad: s.bad ?? judge(sc, s) ?? undefined, then: s.op === 'putPage' ? sc.log.filter((w, i) => i > s.at && w.name === STAMP && w.key === s.key).map((w) => w.args!) : [] }));
        sc.samples = [];
        if (!taken.length) return;
        const doneAt = performance.now();
        track(async (alive) => {
          try {
            const items: CapturedWrite[] = [];
            for (const { s, bad, then } of taken) {
              const out = s.outcome ? await s.outcome : undefined;
              items.push({ op: s.op, seen: s.seen ?? [], encoded: s.encoded ?? [], kept: out?.kept ?? { said: {} }, then, bad: bad ?? (out ? ruledOut(s.op, out, false) ?? undefined : 'readback_failed') });
            }
            await run({ mark, startedAt, doneAt, inTransaction: true, items, bytes: taken.reduce((n, t) => n + t.s.bytes, 0) }, taken.map((t) => t.s.token), alive);
          } finally { for (const t of taken) unhold(t.s.held); }
        }, taken.flatMap((t) => (t.s.token === undefined ? [] : [t.s.token])), taken.length);
      },
    };
    return sc;
  };
  return { atRoot, inTransaction, scope };
}

/** What a scope's `note` reads and writes: its log, and (for the family writes) its samples and the bytes of the arguments it keeps. */
type NoteScope = Pick<Scope, 'log'> & { samples: Array<{ fam?: string; bad?: string }>; famBytes: number };
/**
 * A scope's `note`: each write member the transaction makes, in order, with what judge() reads of it.
 * A family write's arguments are kept only once the scope has a live sample of the same table (the sampled write itself is noted after its sample is taken): a write before it is
 * in the preimage, and familyJudge reads the arguments of same-table writes only. They are kept as the one encoding every sample reads (`capture`, decoded), charged to the scope's family
 * budget; past it the write is `lost` (a later write of the sample's own page is then family_args_unreadable), so a bulk import never keeps its batches in memory until the commit.
 */
const noteInto = (capture: Capture) => (sc: NoteScope): TxScope['note'] => (name, args, path = []) => {
  const table = FAMILY_WRITES.get(name); const fam = table !== undefined;
  // The note runs before the primary write: a family write's arguments are read only as plain data (a getter is never run), as pageKey reads a page write's.
  const plain = fam && plainArgs(args);
  let kept: { args?: unknown[]; lost?: true } | undefined;
  if (name === STAMP) kept = { args };
  else if (fam && sc.samples.some((x) => x.fam === table && !x.bad)) {
    if (!plain) kept = { lost: true };
    else try {
      const seen = capture(args).seen;
      const bytes = heldBytes(seen, MAX_FAMILY_SCOPE_BYTES - sc.famBytes);
      if (sc.famBytes + bytes > MAX_FAMILY_SCOPE_BYTES) kept = { lost: true }; else { sc.famBytes += bytes; kept = { args: seen }; }
    } catch { kept = { lost: true }; } // silent-read-ok: arguments that cannot be encoded are not kept, and a later write of the sample's own page is then not compared
  }
  const cfg = configKeys(name, args);
  const entry: Scope['log'][number] = { name, key: name === 'putPage' || name === 'createVersion' || name === STAMP ? pageKey(name, args) : plain ? familyKey(name, args) : '', path, ...(kept ?? {}), ...(cfg !== undefined ? { cfg } : {}), ...(name === 'executeRaw' ? { sql: args[0], kind: rawKind(args) } : {}), ...(BOOKKEEPING_MEMBERS.has(name) ? { kind: 'bookkeeping' as const } : name === SEAL_MEMBER ? { kind: 'seal' as const } : {}) };
  sc.log.push(entry);
  return fam ? entry : undefined;
};
/** `unsaid` is shared by a sampler and its forks: a loss one of them could not record rides on the next line any of them sends. */
export function createWriteSampler(o: WriteSamplerOptions, unsaid: string[] = [], shared: SamplerShared = {}, parent?: Set<Peer>): WriteSampler {
  const random = o.random ?? Math.random;
  const rate = Math.min(1, Math.max(0, o.rate));
  /** Samples the pipe refused since the last one it took: the next line carries the count, so a shed sample is counted `uncomparable`, never lost as if it were not sampled. */
  // `unsaid`: reasons of losses the journal could not take: the next accepted line carries their count, and settle() retries them
  const send = (event: WriteEvent, token?: number): void => {
    if (token !== undefined) { // a reserved sample: owed already, so a refusal is booked by the child (pipe_unflushed), never recorded here as well
      try {
        let line = JSON.stringify(event) + '\n';
        if (Buffer.byteLength(line) > MAX_SAMPLE_BYTES) line = JSON.stringify({ t: 'write', op: event.op, outcome: 'uncomparable', reason: 'sample_too_large' }) + '\n';
        o.send(line, token);
      } catch { o.release?.(token); }
      return;
    }
    try {
      const carry = Math.min(unsaid.length, MAX_DROPPED); // a line carries at most what the weight rule counts; the rest waits for later lines, never cleared unsaid
      let line = JSON.stringify({ ...event, ...(carry ? { dropped: carry } : {}) }) + '\n';
      if (Buffer.byteLength(line) > MAX_SAMPLE_BYTES) line = JSON.stringify({ t: 'write', op: event.op, outcome: 'uncomparable', reason: 'sample_too_large', ...(carry ? { dropped: carry } : {}) }) + '\n';
      if (o.send(line)) {
        unsaid.splice(0, carry);
        // What the line could not carry goes out now, in the same flush, as loss-only lines of at most MAX_DROPPED each (each is one more uncomparable sample plus its losses, owed and settled like any line): nothing is left waiting in memory for a later sampled write. A refusal stops it; the rest waits exactly as a refused send's does.
        while (unsaid.length > 0) {
          const more = Math.min(unsaid.length, MAX_DROPPED);
          if (!o.send(JSON.stringify({ t: 'write', op: event.op, outcome: 'uncomparable', reason: 'send_shed', dropped: more }) + '\n')) break;
          unsaid.splice(0, more);
        }
        if (unsaid.length > 0 && o.owe?.(unsaid.length)) unsaid.length = 0; // a refusal ended the drain: what is left is owed durably (the worker books it as lost), never left only in memory
      } else if (!o.lost?.('send_shed') && !o.refuse?.(1)) unsaid.push('send_shed');
    } catch { /* the shadow never fails a write */ }
  };
  const uncomparable = (op: string, reason: string): void => send({ t: 'write', op, outcome: 'uncomparable', reason });
  /** Read-backs still running; `abandoned` is set when settle() has counted one, so it sends nothing later (a sample is counted once). */
  /** `count`: how many samples the task owes one event each; `tokens`: the reservations among them. */
  const reading = new Set<{ abandoned: boolean; done: Promise<void>; tokens?: number[]; count?: number }>();
  /** Off the request path, and nothing in it may escape: an encode that throws (a segmented page's body getters) is one more uncomparable sample. */
  /** `own`: how much the sampled write itself moves the write counter (one follow batch; none in a transaction the follower does not see), so only a move beyond it is another write. */
  const readBackAndSend = (engine: BrainEngine, name: string, args: unknown[], encoded: unknown[], targets: PageRef[], pre: PreImage, kept: Kept | undefined, before: number | undefined, then: unknown[][] = [], pin?: Pin, own = 1): void => {
    const sample = { abandoned: false, done: Promise.resolve() };
    sample.done = (async () => {
      try {
        if (!kept) throw new Error('result_unreadable');
        const result = { knowledge_revision: kept.revision };
        const back = await boundedReadBack(engine, name, targets, pageSet(targets, pre));
        const after = o.generation?.();
        // A brain other processes can write (not PGLite, whose single-writer file lock rules them out) needs the data fence (write-compare.ts). The counter (this process's writes to pages or links, whichever rows) keeps deciding
        // too, because the fence exempts the write's own target rows, which a concurrent same-process write can change (a link's context, a page's contextual-retrieval mode). The one exemption: an in-transaction putPage
        // whose fence completed and whose page was pinned just before the commit: the fence and the pin (the revision and every compared field of the page, read again here) cover its target rows, so the counter does not also decide.
        // A fence that failed marks the sample moved. Without a completed fence the counter decides, as it always did.
        const counterMoved = before !== undefined && after !== undefined && after - before > own;
        const fence = hasCapability(engine, 'postgres_admin') ? await fenced(engine, name, args, targets, pre, result, back, pin?.revision) : undefined;
        const pinMoved = pin !== undefined && readBackText(encodeValue({ pages: [back.pages[0]], links: [] })) !== pin.text;
        const moved = fence === undefined ? counterMoved : fence !== 'clear' || pinMoved || (pin === undefined && counterMoved);
        if (!sample.abandoned) send({ t: 'write', op: name, v: WRITE_SAMPLE_FORMAT, producer_adapter_version: shadowAdapterVersion(), args: encoded, ...(ID_TARGET_WRITES.has(name) ? { targets } : {}), pre, post: encodeValue(back), moved, ...kept.said, ...(then.length ? { then: then.map((a) => encodeArgs(a, { left: CAPTURE_BUDGET_BYTES })) } : {}) });
      } catch { if (!sample.abandoned) uncomparable(name, 'readback_failed'); }
    })();
    reading.add(sample); void sample.done.finally(() => reading.delete(sample));
  };
  /** Runs `body` off the request path as a tracked read-back of `count` samples: settle() waits for it, and once it is abandoned (`alive` false) it sends nothing. */
  const track = (body: (alive: () => boolean) => Promise<void>, tokens: number[] = [], count = 1): void => {
    const sample = { abandoned: false, done: Promise.resolve(), tokens, count };
    sample.done = body(() => !sample.abandoned).catch(() => undefined);
    reading.add(sample); void sample.done.finally(() => reading.delete(sample));
  };
  /** The arguments as the sample keeps them: encoded once, when the call is made, and the shadow's own decoded copy of that encoding, which it reads from then on. */
  const capture = (args: unknown[]): { encoded: unknown[]; text: string; seen: unknown[] } => {
    const encoded = encodeArgs(args, { left: CAPTURE_BUDGET_BYTES });
    return { encoded, text: JSON.stringify(encoded), seen: encoded.map(decodeValue) };
  };
  /**
   * Watches the primary call's outcome from when it is made: what it returned (read as it returns, before its caller holds it) and, for a late reader (LATE_READERS:
   * putPage reads part of its arguments after its first await, as it does with sampling off), whether those arguments changed before it returned (the sample would
   * then not say what it wrote). They are read again only as plain data (plainArgs first: a getter is never run); anything else counts as changed.
   * `held` says whether the write's hold is still closed: a write that settles while it is closed sent its statements past the hold (a path that reached the raw
   * engine or driver), so its preimage may have been read after it wrote. Its sample is then not compared (`hold_bypassed`).
   */
  const watch = (name: string, value: unknown, args: unknown[], text: string, held: () => boolean): { outcome: Promise<{ failed: boolean; kept?: Kept; changed: boolean; bypassed: boolean }> } => {
    const late = LATE_READERS.has(name);
    const changedNow = (): boolean => { if (!late) return false; try { return !plainArgs(args) || JSON.stringify(encodeArgs(args, { left: CAPTURE_BUDGET_BYTES })) !== text; } catch { return true; } };
    if (!isThenable(value)) return { outcome: Promise.resolve({ failed: false, kept: keep(name, value), changed: changedNow(), bypassed: held() }) };
    return { outcome: value.then((result) => ({ failed: false, kept: keep(name, result), changed: changedNow(), bypassed: held() }), () => ({ failed: true, changed: false, bypassed: false })) };
  };
  /**
   * A pilot write inside a transaction. It runs when it is called, with its arguments as its caller passed them, as with sampling off; only the statements it sends, and
   * every statement sent on the transaction after them, wait in the transaction's hold (statement-hold.ts) while its preimage is read on the transaction's own connection, in
   * a savepoint sent ahead of them. The hold opens when the read ends (on Postgres each of its statements is bounded by what is left of the preimage timeout), and the held
   * statements go out in the order they were sent. A write made while another one's read holds the transaction reads its own preimage at its place in that order
   * (statement-hold.ts `closeHoldInOrder`): after the statements sent before its call, before the ones sent after it; every hold is bounded by the timeout counted from
   * the call that closed it. The sample waits for the commit (TxScope.commit); a rolled-back transaction drops it. Nothing is held, and the sample is not compared
   * (`in_transaction_busy`), when a call that took a callback (a nested transaction) is running or a nested transaction is open.
   */
  const inTransaction = (scope: Scope, tx: BrainEngine, name: string, args: unknown[], run: () => unknown): unknown => {
    const s: TxSample = { at: scope.log.length, key: '', op: name };
    scope.samples.push(s);
    let free = (): void => {}; const held = { abandoned: false, done: new Promise<void>((resolve) => { free = resolve; }) }; // settle() waits for the commit or the rollback too
    reading.add(held); s.held = held; s.free = () => { reading.delete(held); free(); };
    const h = scope.hold;
    let kept: { encoded: unknown[]; text: string; seen: unknown[] } | undefined; let targets: PageRef[] = [];
    try {
      kept = capture(args);
      s.key = pageKey(name, kept.seen);
      s.bad = (knownOptions(name, kept.seen) ? judge(scope, s) : 'unknown_option') ?? undefined;
      if (!s.bad && ([...scope.running].some((c) => c.callback) || h.nested > 0)) s.bad = 'in_transaction_busy';
      if (!s.bad) {
        targets = pageRefs(name, kept.seen);
        if (!targets.length) throw new Error('target_unresolved');
        if (targets.length > MAX_PRE_PAGES) throw new Error('preimage_too_large');
      }
    } catch (error) { s.bad ??= reasonOf(error); }
    if (s.bad || !kept) return run();
    const { encoded, text, seen } = kept;
    const before = o.generation?.();
    const deadline = Date.now() + (o.preimageTimeoutMs ?? PREIMAGE_TIMEOUT_MS);
    const closing = closeHoldInOrder(h); // closed now when idle; else at this call's place in the queue
    let opened = false;
    let value: unknown;
    try { value = run(); } catch (error) { void closing.then((open) => open()); s.bad = 'primary_write_failed'; throw error; }
    const { outcome } = watch(name, value, args, text, () => !opened);
    let pre: PreImage | undefined;
    const read = (async () => {
      const open = await closing;
      try {
        pre = await readPreimage(scope.root, name, targets, undefined, tx, undefined, false, deadline);
        if (temporalLinkWrite(name, seen, targets, pre, isTemporalLinkType)) { s.bad ??= 'temporal_state'; pre = undefined; }
      } catch (error) { s.bad ??= reasonOf(error); pre = undefined; } finally { opened = true; open(); } // the savepoint is rolled back by now: the held statements go out after it
    })();
    const call = { name: 'shadow-sample', callback: false, done: Promise.resolve() };
    call.done = (async () => {
      await read;
      const out = await outcome;
      if (out.failed) { s.bad ??= 'primary_write_failed'; return; }
      if (out.bypassed) s.bad ??= 'hold_bypassed';
      if (out.changed) s.bad ??= 'args_changed';
      if (pre && !s.bad) { const copy = pre; s.read = (then) => readBackAndSend(scope.root, name, seen, encoded, targets, copy, out.kept, before, then, s.pin, scope.followed ? 1 : 0); }
    })().catch(() => { s.bad ??= 'preimage_unreadable'; }).finally(() => { scope.running.delete(call); });
    scope.running.add(call); // the transaction's end waits for it (wrapper.ts drained), so the hold is open before the COMMIT
    return value;
  };
  /**
   * A pilot write outside a transaction on PGLite (Postgres writes go through the write capture: captureSampling). It runs when it is called, as with sampling off, inside its own hold (statement-hold.ts `rootHold`): the statements it sends wait
   * until its preimage is read in a read-only snapshot of its own, or the preimage timeout passes (the sample is then not compared). Other callers are never held:
   * a statement another caller sends through the same engine while the hold is closed opens it at once (statement-hold.ts `overtakeRoot`, ruling
   * EMBER-lane12:0108-PST), so the held statements go first, in order, and the sample is not compared (`hold_overtaken`).
   */
  const atRoot = (engine: BrainEngine, name: string, args: unknown[], run: () => unknown): unknown => {
    let kept: { encoded: unknown[]; text: string; seen: unknown[] };
    try { kept = capture(args); } catch (error) { uncomparable(name, reasonOf(error)); return run(); }
    const { encoded, text, seen } = kept;
    if (!knownOptions(name, seen)) { uncomparable(name, 'unknown_option'); return run(); }
    const hold = newHold();
    const close = closeHold(hold);
    let opened = false;
    let overtaken = false;
    const settled = registerRootHold(engine, hold, () => { overtaken = true; open(); });
    const open = (): void => { opened = true; settled(); close(); };
    const before = o.generation?.();
    let value: unknown;
    try { value = rootHold.run({ engine, hold }, run); } catch (error) { open(); uncomparable(name, 'primary_write_failed'); throw error; }
    const { outcome } = watch(name, value, args, text, () => !opened);
    const ms = o.preimageTimeoutMs ?? PREIMAGE_TIMEOUT_MS;
    const deadline = Date.now() + ms;
    track(async (alive) => {
      const signal = { aborted: false };
      let pre: PreImage; let targets: PageRef[] = [];
      try {
        pre = await timeout((async () => {
          targets = await targetsOf(engine, name, seen);
          if (targets.length > MAX_PRE_PAGES) throw new Error('preimage_too_large'); // refused before any preimage read: the read-back looks at every named page
          return readPreimage(engine, name, targets, signal, undefined, undefined, false, deadline);
        })(), ms, () => { signal.aborted = true; open(); });
        if (temporalLinkWrite(name, seen, targets, pre, isTemporalLinkType)) throw new Error('temporal_state');
      } catch (error) {
        open();
        const out = await outcome;
        if (alive()) uncomparable(name, out.failed ? 'primary_write_failed' : overtaken ? 'hold_overtaken' : reasonOf(error));
        return;
      } finally { open(); }
      const out = await outcome;
      if (!alive()) return;
      if (out.failed) { uncomparable(name, 'primary_write_failed'); return; }
      if (overtaken) { uncomparable(name, 'hold_overtaken'); return; }
      if (out.bypassed) { uncomparable(name, 'hold_bypassed'); return; }
      if (out.changed) { uncomparable(name, 'args_changed'); return; }
      readBackAndSend(engine, name, seen, encoded, targets, pre, out.kept, before);
    });
    return value;
  };
  /** The family sampling (write-families.ts): chunk, tag and alias writes on an engine that is not Postgres, in the pilot's hold and track structure. */
  const family = familySampling({
    send, uncomparable, track, capture, watch, timeout, reasonOf,
    pending: () => { let free = (): void => {}; const held = { abandoned: false, done: new Promise<void>((resolve) => { free = resolve; }) }; reading.add(held); return { held, free: () => { reading.delete(held); free(); } }; }, // settle() waits for the commit or the rollback too
    generation: () => (o.familyGeneration ?? o.generation)?.(),
    preimageMs: o.preimageTimeoutMs ?? PREIMAGE_TIMEOUT_MS,
  });
  const pg = captureSampling({ shared, send, track, capture, watch, note: noteInto(capture), reserve: o.reserve ? () => { try { return o.reserve!() ?? null; } catch { return null; } } : NO_RESERVE,
    unreserved: () => { if (!o.lost?.('unreserved') && !o.refuse?.(1)) unsaid.push('unreserved'); } });
  const forks = new Set<Peer>(); // the live forks of this sampler: the root's settle waits for theirs too, and one that settles itself leaves
  const peer: Peer = {
    idle: () => Promise.all([...[...reading].map((r) => r.done), ...[...forks].map((f) => f.idle())]),
    busy: () => reading.size > 0 || [...forks].some((f) => f.busy()),
    abandon: () => {
      let left = 0;
      for (const r of reading) {
        r.abandoned = true;
        for (const t of r.tokens ?? []) o.release?.(t); // reserved: owed already, the child books them (pipe_unflushed)
        left += Math.max(0, (r.count ?? 1) - (r.tokens?.length ?? 0)); // every sample of the task that has no reservation is booked lost once (a transaction's job holds one per sampled write)
      }
      reading.clear(); while (left > 0) { const k = Math.min(left, MAX_DROPPED); if (!o.lost?.('readback_abandoned', k)) { for (let i = 0; i < left; i++) unsaid.push('readback_abandoned'); break; } left -= k; } // one append and flush per MAX_DROPPED samples (recordLost's cap), not per sample: the event loop is not held; a refused batch and the rest after it are carried
      for (const f of forks) f.abandon(); }, // not sent later
  };
  parent?.add(peer);
  return {
    fork: () => createWriteSampler(o, unsaid, shared, forks),
    samples: () => rate > 0,
    holds: (engine) => rate > 0 && !onPostgres(engine),
    async prepare(engine) {
      try { if (rate > 0 && onPostgres(engine)) { shared.reader ??= captureReader(engine); await shared.reader.start(); } } catch { /* no reader: samples are capture_unbounded */ }
    },
    captureScope: (engine) => (rate > 0 && onPostgres(engine) ? pg.scope(engine) : undefined),
    async settle(ms) {
      // Waits until no read-back runs, within `ms`: a tracked root task that finishes starts its read-back then (readBackAndSend), so one snapshot of `reading` would miss it.
      let over = false; let timer: ReturnType<typeof setTimeout> | undefined; // one timer for the whole wait: a clock that moves cannot stretch it
      const bound = new Promise<void>((resolve) => { timer = setTimeout(() => { over = true; resolve(); }, ms); });
      while (!over && peer.busy()) await Promise.race([bound, peer.idle()]); // a read-back that starts while waiting (a selected write's, once the write returns) is waited for too
      clearTimeout(timer);
      peer.abandon(); parent?.delete(peer);
      for (const reason of unsaid.splice(0)) if (!o.lost?.(reason) && !o.refuse?.(1)) unsaid.push(reason); // the final handoff, whether or not another sample comes
    },
    wrap(name, fn, ctx) {
      const kind = memberKind(name);
      if (kind !== 'mapped' && kind !== 'unmapped' && kind !== 'raw') return fn;
      return function sampledWrite(this: unknown, ...args: unknown[]) {
        const run = (): unknown => fn.apply(this, args);
        let sampled = false;
        try { sampled = o.active() && random() < rate && ctx.mayWrite(name, args); } catch { /* not sampled */ }
        if (!sampled) return run();
        // A chunk, tag or alias write on an engine that is not Postgres is compared (write-families.ts); on Postgres it stays a bare count below.
        if ((FAMILY_WRITES.has(name) || FAMILY_SKIPS.has(name)) && !onPostgres(ctx.scope ? (ctx.scope as Scope).root : ctx.engine)) {
          return family.sample(name, args, { engine: ctx.engine, scope: ctx.scope as Scope | undefined, inTransaction: ctx.inTransaction, nested: !!ctx.nested, txSampled: transactionWritesSampled }, run);
        }
        if (!PILOT_WRITES.has(name)) { send({ t: 'write', op: name, outcome: 'capability_missing', family: writeFamily(name, sampledStatements(name, args)) }); return run(); }
        // Postgres: the write runs when it is called, as with sampling off; nothing is held, deferred or read before it. The write capture compares it after its commit.
        if (onPostgres(ctx.scope ? (ctx.scope as Scope).root : ctx.engine)) {
          const sc = ctx.scope as CaptureScope | undefined;
          if (ctx.inTransaction) return sc?.capture ? pg.inTransaction(sc, name, args, ctx.path ?? [], run) : (uncomparable(name, 'in_transaction'), run());
          if (!plainArgs(args)) { uncomparable(name, 'unreadable_args'); return run(); }
          return pg.atRoot(name, args, run);
        }
        // Write sampling is off inside transactions: the write runs as with sampling off, nothing it sends is held, and its arguments are not read.
        if (ctx.inTransaction) {
          const scope = transactionWritesSampled && !ctx.nested ? ctx.scope as Scope | undefined : undefined; // tests only: an outermost transaction's pilot writes are compared after its commit
          if (!scope) { uncomparable(name, 'in_transaction'); return run(); }
          return inTransaction(scope, ctx.engine, name, args, run);
        }
        // Read as plain data only: a getter, a Proxy, a class instance (a query builder) or a callable value is never read by the shadow, and that sample is not compared.
        if (!plainArgs(args)) { uncomparable(name, 'unreadable_args'); return run(); }
        // Another sampled write's root hold on this engine is closed or still sending: this write is not held, so it overtakes that hold as any other caller
        // does and is saved after it, in call order (statement-hold.ts `rootHoldBusy`). Neither sample is compared.
        if (rootHoldBusy(ctx.engine)) { uncomparable(name, 'hold_overtaken'); return run(); }
        return atRoot(ctx.engine, name, args, run);
      };
    },
    scope(root, opts) {
      const followed = opts?.followed !== false;
      const sc: Scope = {
        root, log: [], samples: [], hold: newHold(), inflight: 0, running: new Set(), nested: 0, followed, famBytes: 0,
        note: (name, args, path) => noteInto(capture)(sc)(name, args, path),
        beforeCommit: async (tx) => {
          try {
            if (!hasCapability(sc.root, 'postgres_admin')) return; // the fence (and so the pin) runs only where others can write
            const pending = sc.samples.filter((s) => s.read && !s.bad && s.op === 'putPage');
            if (!pending.length) return;
            // A call still running (pipelined, not awaited) may send statements inside the savepoint below, which is rolled back: nothing is read, and the sample is not comparable.
            if (sc.inflight > 0 || sc.hold.nested > 0 || !holdIdle(sc.hold)) { for (const s of pending) s.bad ??= 'in_transaction_busy'; return; }
            const open = closeHold(sc.hold); // a statement sent while the savepoint below is open waits until it is rolled back
            try {
              for (const s of pending) {
                const [source, slug] = s.key.split('\0');
                try {
                  s.pin = await inSavepoint(tx, async (inner) => {
                    await digestQuery(inner)(`SET LOCAL statement_timeout = ${PREIMAGE_TIMEOUT_MS}`); // bounds the read; the savepoint's rollback takes it away
                    // The typed read the read-back makes, with the same three state columns, on the transaction's own connection (no links: the pin is the page alone).
                    const [page] = (await readBack(inner, [{ source: source!, slug: slug! }], [], readStateColumns(inner))).pages as Array<{ knowledge_revision?: unknown } | null>;
                    if (!page || typeof page.knowledge_revision !== 'string') throw new Error('pin_missing');
                    return { revision: page.knowledge_revision, text: readBackText(encodeValue({ pages: [page], links: [] })) };
                  });
                } catch { s.bad ??= 'preimage_unreadable'; } // silent-read-ok: an unreadable pin leaves the sample uncomparable (s.bad), never a pass // capability-refusal-ok: a refusal here is a read the sampler could not make, and the sample is then not compared
              }
            } finally { open(); }
          } catch { /* the shadow never fails a write */ } // silent-read-ok: nothing is read or sent here, and a sample without its pin keeps the counter and the write's returned revision // capability-refusal-ok: the sampler never fails or changes a primary write
        },
        unsettled: (reason) => { for (const s of sc.samples) if (!s.read) s.bad ??= reason; },
        open: () => ++sc.nested,
        drop: (id) => { for (let i = sc.log.length - 1; i >= 0; i--) if (sc.log[i]!.path.includes(id)) { sc.log.splice(i, 1); for (const s of sc.samples) if (s.at > i) s.at--; } },
        release: () => { for (const s of sc.samples) s.free?.(); },
        commit: () => { for (const s of sc.samples) { if (s.held?.abandoned) continue; const family = s.fam && !s.bad && s.famPre ? familyJudge(sc.log, s.at, s.op, s.famPre) : undefined; /* a family sample: the later writes it allows, replayed after it in order */ const bad = s.bad ?? (s.fam ? family?.bad : judge(sc, s)); if (bad || !s.read) uncomparable(s.op, bad ?? 'in_transaction'); else s.read(family ? family.then : s.op === 'putPage' ? sc.log.filter((w, i) => i > s.at && w.name === STAMP && w.key === s.key).map((w) => w.args!) : []); s.free?.(); } },
      };
      return sc;
    },
  };
}
