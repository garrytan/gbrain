/**
 * The replay half of the piece seed's crash recovery: settling the import call a crash interrupted. The runner
 * (src/shadow/seed-pieces.ts) owns the progress object, its checkpoints and the stop types; this module works on that
 * one object through `ReplayHost` and never writes a progress file, so there is one checkpoint policy.
 */
import type { DigestPlan, KeysetRow } from '../core/persistence/graduation-digest.ts';
import type { SeedDigest, SeedFollowResult, SeedImportResult } from '../core/rust-engine/store.ts';
import { rowDigest, sortKey } from './follow-digest.ts';
import { nextGeneration } from './follower.ts';
import type { PieceFaults, PieceSeedOptions, PieceTarget, RelationRead } from './seed-pieces.ts';
import type { SeedProgress, SeedProgressIntent } from './seed-progress.ts';
import { SeedStop, type SeedStopCode } from './seed-stop.ts';

/** One capped read of the primary, as the runner's `piece` returns it. */
export type ReplayRead = { ok: true; value: { rows: KeysetRow[]; truncated: boolean }; ms: number } | { ok: false; ms: number; code: string | null };

/** What settling needs of the runner. `progress` is the runner's own object (changes show in its next checkpoint). */
export interface ReplayHost {
  readonly target: PieceTarget;
  readonly progress: SeedProgress;
  readonly reads: ReadonlyMap<string, RelationRead>;
  readonly opts: Pick<PieceSeedOptions, 'scratchStore' | 'diskFloor' | 'onEvent'> & { faults?: Pick<PieceFaults, 'afterReplay'> };
  /** The rows one interval read asks for (a timeout shrinks it). */
  readonly readLimit: number;
  checkpoint(): void;
  /** After a read timeout: the next smaller limit (the copy path's policy), or throws the stop of a one-row timeout or of too many in a row. */
  shrinkAfterTimeout(relation: string, limit: number, timeouts: number, result: { ms: number; code: string | null }): number;
  /** Counts rows toward this run's total. */
  addRows(n: number): void;
  /** One capped read-only piece of `read`'s relation: the rows in `(after, last]`, at most `limit`. */
  readPiece(relation: string, read: DigestPlan, after: readonly string[] | null, last: readonly string[], limit: number): Promise<ReplayRead>;
  stop(code: SeedStopCode, message: string, detail?: Record<string, string | number | boolean | null>, reason?: string): SeedStop;
  importFailure(relation: string, e: unknown, phase: 'copy' | 'replay' | 'recount', reason?: string): SeedStop;
  checkpointFailure(reason: 'receipt_read', e: unknown): SeedStop;
}

/** A code edge naming a chunk the store never received (rust/crates/gbrain-store/src/seed/history.rs `require_chunk`). */
const MISSING_CHUNK = /violates foreign key constraint "code_edges_(chunk|symbol)_(from|to)_chunk_id_fkey"/;

/**
 * The deferral reason of a store error a live brain can cause for single rows (the seed splits the call and defers those
 * rows to catch-up), or null for any other error: a child of a page created after the pages piece, a natural-key
 * collision, a code edge of a chunk created after the chunks piece.
 */
export function raceReason(code: string, message: string): string | null {
  if (code === 'page_not_found') return 'missing_parent_page';
  if (code !== 'constraint_violation') return null;
  if (/duplicate key/.test(message)) return 'natural_key_collision';
  return MISSING_CHUNK.test(message) ? 'missing_parent_chunk' : null;
}
/**
 * Relations a new store already holds rows of (its default source and config): an import call there skips the rows equal
 * to those defaults. A committed crashed call in one of them is recounted on a new scratch store, which holds the same
 * defaults, instead of replayed (`sources` rows cannot be removed, and a replay cannot tell a skipped row from a written one).
 */
const BOOTSTRAP_RELATIONS = new Set(['sources', 'config']);
/** The relations whose digest entries a removed row takes with it (rust/crates/gbrain-store/src/seed/follow.rs `CARRIED`): a displaced page takes its tags. */
const DISPLACE_CARRIES: Readonly<Record<string, readonly string[]>> = { pages: ['tags'] };

/** The store's sort-key range `[lo, hi)` of an import call's interval `(cursor_before, last_key]`. */
function intervalBounds(intent: SeedProgressIntent, key: DigestPlan['key'] | undefined): { lo: string | null; hi: string | null } {
  if (!key) return { lo: null, hi: null };
  return {
    lo: intent.cursor_before ? `${sortKey(key, intent.cursor_before).toString('hex')}00` : null,
    hi: `${sortKey(key, intent.last_key).toString('hex')}00`,
  };
}

function sameKey(a: readonly string[] | null, b: readonly string[] | null): boolean {
  return a === null || b === null ? a === b : a.length === b.length && a.every((v, i) => v === b[i]);
}

function errCode(e: unknown): string {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' ? c : '';
}

/** What replaying one interval came to: `deferred` rows (by reason) of sub-pieces the store refused, whose old `retained` entries stay. */
interface ReplayOutcome { rows: number; result: SeedFollowResult; removed: Record<string, number>; deferred: Record<string, number>; retained: number }

export class IntervalSettler {
  constructor(private readonly host: ReplayHost) {}

  /**
   * Settles an import call a crash interrupted. The store's digest entry for the call's first row says whether it
   * committed (a failed probe stops the seed: it is never read as "not committed"). A committed call is replayed: its
   * interval is read again from the primary and written through `replaceInterval`, and the replay's own counters are
   * added, so the counters stay exact. `sources` rows cannot be removed, so a committed `sources` call is proven by the
   * witness alone. An uncommitted call is simply read again from the cursor.
   */
  async settleIntent(): Promise<void> {
    const intent = this.host.progress.intent;
    if (!intent) return;
    const rel = this.host.progress.relations[intent.relation]!;
    const info = this.host.reads.get(intent.relation);
    let committed: boolean;
    try {
      // Committed: the store holds an entry anywhere in the call's interval. The first row's witness is not enough: a
      // replay that already ran may have removed that row, and a second crash must settle the same way as the first.
      const { lo, hi } = intervalBounds(intent, info?.read.key);
      // (A relation the primary no longer has is judged by the witness alone: there is no key to bound the interval by.)
      const entries = intent.first_sort === null ? []
        : info ? await this.host.target.relationEntries(this.host.progress.seed_id, intent.relation, lo, hi, 1)
          : await this.host.target.relationEntries(this.host.progress.seed_id, intent.relation, intent.first_sort, null, 1);
      // A saved replay baseline also proves it: a replay starts only on a committed call, and a later replay may have
      // emptied the interval (the primary deleted its rows) after it displaced entries the baseline still accounts for.
      committed = info ? entries.length > 0 || intent.replay != null : entries[0]?.sort === intent.first_sort;
    } catch (e) {
      throw this.host.checkpointFailure('receipt_read', e);
    }
    if (committed && info && BOOTSTRAP_RELATIONS.has(intent.relation) && this.host.opts.scratchStore) {
      const count = await this.recountOnScratch(intent, info);
      rel.rows_read += count.rows;
      rel.imported += count.result.imported;
      rel.skipped += count.result.skipped;
      rel.dropped += count.result.dropped;
      rel.unmapped_columns = [...new Set([...rel.unmapped_columns, ...count.result.unmapped_columns])].sort();
      for (const [kind, n] of Object.entries(count.result.losses ?? {})) this.host.progress.values[kind] = (this.host.progress.values[kind] ?? 0) + n;
      this.host.progress.uncertain.push({
        relation: intent.relation, call: intent.call, rows: count.rows, outcome: 'witness', upserted: count.result.imported, dropped: count.result.dropped,
        ...(count.unmatched > 0 ? { unverified: count.unmatched } : {}),
      });
      this.host.addRows(count.rows);
    } else if (committed && info && !BOOTSTRAP_RELATIONS.has(intent.relation)) {
      const replay = await this.replayInterval(intent, info);
      rel.rows_read += replay.rows;
      const deferredRows = Object.values(replay.deferred).reduce((x, y) => x + y, 0);
      if (deferredRows > 0) {
        // The failed replaces were whole transactions: the call's committed entries are still in the store.
        const d = (this.host.progress.deferred[intent.relation] ??= {});
        for (const [reason, n] of Object.entries(replay.deferred)) d[reason] = (d[reason] ?? 0) + n;
        rel.retained_entries = (rel.retained_entries ?? 0) + replay.retained;
      }
      rel.imported += replay.result.upserted;
      rel.dropped += replay.result.dropped;
      rel.unmapped_columns = [...new Set([...rel.unmapped_columns, ...replay.result.unmapped_columns])].sort();
      for (const [kind, n] of Object.entries(replay.result.losses)) this.host.progress.values[kind] = (this.host.progress.values[kind] ?? 0) + n;
      for (const [name, n] of Object.entries(replay.removed)) {
        const r = this.host.progress.relations[name];
        if (r && n > 0) r.displaced_entries = (r.displaced_entries ?? 0) + n;
      }
      // A deferred sub-piece leaves the call's counters unknown (what it wrote before the crash is in the store, uncounted).
      this.host.progress.uncertain.push(deferredRows > 0
        ? { relation: intent.relation, call: intent.call, rows: intent.rows, outcome: 'unknown' }
        : {
          relation: intent.relation, call: intent.call, rows: replay.rows, outcome: 'replayed',
          upserted: replay.result.upserted, deleted: replay.result.deleted, dropped: replay.result.dropped, displaced: replay.result.displaced,
        });
    } else if (committed) {
      // No scratch store to recount on: the rows are in the store, their counters are not known.
      rel.rows_read += intent.rows;
      this.host.progress.uncertain.push({ relation: intent.relation, call: intent.call, rows: intent.rows, outcome: 'unknown' });
    }
    if (committed) {
      rel.cursor = intent.last_key;
      rel.calls = intent.call;
    }
    this.host.progress.intent = null;
    this.host.opts.onEvent?.({ kind: 'settled', relation: intent.relation, detail: committed ? 'committed' : 'not_committed' });
    this.host.checkpoint();
  }

  /**
   * A committed crashed call in `sources` or `config`: the rows the store committed (its own entries in the interval, so
   * the count is the store's whatever the primary holds now) that the primary still holds unchanged, imported into a new
   * scratch store for the counters. A committed row the primary no longer holds as it was cannot be recounted: it is
   * counted in `rows` and reported as `unmatched`.
   */
  private async recountOnScratch(intent: SeedProgressIntent, info: RelationRead): Promise<{ rows: number; unmatched: number; result: SeedImportResult }> {
    const { lo, hi } = intervalBounds(intent, info.read.key);
    const committed = new Map<string, string>();
    try {
      for (let from = lo; ;) {
        const page = await this.host.target.relationEntries(this.host.progress.seed_id, intent.relation, from, hi, 5000);
        for (const e of page) committed.set(e.sort, e.digest);
        if (page.length < 5000) break;
        from = `${page[page.length - 1]!.sort}00`;
      }
    } catch (e) {
      throw this.host.checkpointFailure('receipt_read', e);
    }
    const total: SeedImportResult = { imported: 0, skipped: 0, dropped: 0, unmapped_columns: [], losses: {} } as SeedImportResult;
    let matched = 0;
    let scratch: Awaited<ReturnType<NonNullable<PieceSeedOptions['scratchStore']>>> | null = null;
    try {
      scratch = await this.host.opts.scratchStore!();
      await scratch.importRelation(this.host.progress.seed_id, intent.relation, [], []);
      await this.readIntervalPieces(intent, info, async rows => {
        const keep = rows.filter(r => committed.get(sortKey(info.read.key, r.key).toString('hex')) === rowDigest(r.values).toString('hex'));
        if (!keep.length) return;
        const digests = keep.map((r): SeedDigest => ({ sort: sortKey(info.read.key, r.key).toString('hex'), digest: rowDigest(r.values).toString('hex') }));
        const part = await scratch!.importRelation(this.host.progress.seed_id, intent.relation, keep.map(r => r.values), digests);
        matched += keep.length;
        total.imported += part.imported;
        total.skipped += part.skipped;
        total.dropped += part.dropped;
        total.unmapped_columns = [...new Set([...total.unmapped_columns, ...part.unmapped_columns])].sort();
        for (const [kind, n] of Object.entries(part.losses ?? {})) total.losses[kind] = (total.losses[kind] ?? 0) + n;
      });
      return { rows: committed.size, unmatched: committed.size - matched, result: total };
    } catch (e) {
      if (e instanceof SeedStop) throw e;
      throw this.host.importFailure(intent.relation, e, 'recount');
    } finally {
      await scratch?.close().catch(() => undefined);
    }
  }

  /**
   * Reads the rows of `(cursor_before, last_key]` as the primary holds them now, one capped piece at a time, and hands each
   * piece to `each` with the end of the store range it covers (`null` for the last piece: the interval's own end), so
   * memory holds one piece however large the interval has grown since the crash.
   */
  private async readIntervalPieces(
    intent: SeedProgressIntent, info: RelationRead, each: (rows: KeysetRow[], end: string | null, limit: number) => Promise<void>,
    resume?: { after: string[] | null; limit: number; onShrink: (limit: number, after: readonly string[] | null) => void },
  ): Promise<void> {
    const { read } = info;
    let after: readonly string[] | null = resume ? resume.after : intent.cursor_before;
    let limit = resume ? Math.min(resume.limit, this.host.readLimit) : this.host.readLimit;
    let timeouts = 0;
    for (;;) {
      // The runtime disk floor holds here too: a replay or recount writes, and it runs before the copy's own check.
      this.host.opts.diskFloor?.();
      const from = after;
      const res = await this.host.readPiece(intent.relation, read, from, intent.last_key, limit);
      // A timeout reads the same cursor again with fewer rows; it never advances `after` and the deadline stays the piece's own.
      if (!res.ok) {
        limit = this.host.shrinkAfterTimeout(intent.relation, limit, ++timeouts, res);
        resume?.onShrink(limit, after);
        continue;
      }
      timeouts = 0;
      const rows = res.value.rows;
      const last = rows.length < limit && !res.value.truncated;
      await each(rows, last ? null : `${sortKey(read.key, rows[rows.length - 1]!.key).toString('hex')}00`, limit);
      if (last) return;
      after = rows[rows.length - 1]!.key;
    }
  }

  /**
   * Reads `(cursor_before, last_key]` again, piece by piece, and makes the store's entries in that interval exactly those
   * rows. Before the first piece it writes the digest entry counts the store holds (the intent's `replay` baseline), so a
   * replay that crashes and is repeated still knows how many entries it removed outside the interval (rows it displaced,
   * with their tags): `removed` per relation.
   */
  private async replayInterval(intent: SeedProgressIntent, info: RelationRead): Promise<ReplayOutcome> {
    const { read } = info;
    const { lo, hi } = intervalBounds(intent, read.key);
    const affected = [intent.relation, ...(DISPLACE_CARRIES[intent.relation] ?? [])];
    try {
      if (!intent.replay) {
        const held: Record<string, number> = {};
        for (const name of affected) held[name] = (await this.host.target.relationDigest(this.host.progress.seed_id, name, null, null)).rows;
        intent.replay = { held, interval: (await this.host.target.relationDigest(this.host.progress.seed_id, intent.relation, lo, hi)).rows };
        this.host.checkpoint();
      }
    } catch (e) {
      if (e instanceof SeedStop) throw e;
      throw this.host.checkpointFailure('receipt_read', e);
    }
    // A position a stop saved continues the replay there, with the counters of the sub-pieces before it. It counts only for the
    // crash receipt it names: any difference from the intent drops it and the replay starts at the call's start.
    let saved = intent.replay!.resume;
    if (saved && !(saved.relation === intent.relation && saved.call === intent.call && sameKey(saved.cursor_before, intent.cursor_before) && sameKey(saved.last_key, intent.last_key))) {
      delete intent.replay!.resume;
      saved = undefined;
    }
    const sum: SeedFollowResult = { upserted: 0, deleted: 0, skipped_older: 0, displaced: 0, dropped: 0, unmapped_columns: [], losses: {} };
    let rows = 0;
    let retained = 0;
    const deferred: Record<string, number> = {};
    let from = lo;
    if (saved) {
      rows = saved.rows;
      retained = saved.retained;
      Object.assign(deferred, saved.deferred);
      Object.assign(sum, saved.result, { unmapped_columns: [...saved.result.unmapped_columns], losses: { ...saved.result.losses } });
      if (saved.after) from = `${sortKey(read.key, saved.after).toString('hex')}00`;
    }
    // Saves where the replay is (written with the progress file): after a sub-piece that is not the interval's last, and after a shrink.
    const save = (limit: number, after: string[] | null): void => {
      intent.replay!.resume = {
        relation: intent.relation, call: intent.call, cursor_before: intent.cursor_before, last_key: intent.last_key, limit, after, rows, retained,
        deferred: { ...deferred }, result: { ...sum, unmapped_columns: [...sum.unmapped_columns], losses: { ...sum.losses } },
      };
      this.host.checkpoint();
    };
    await this.readIntervalPieces(intent, info, async (piece, end, limit) => {
      const upto = end ?? hi; // the last piece runs to the interval's end, so deletions after the final row go too
      const digests = piece.map((r): SeedDigest => ({ sort: sortKey(read.key, r.key).toString('hex'), digest: rowDigest(r.values).toString('hex') }));
      let part: SeedFollowResult | null = null;
      try {
        part = await this.host.target.replaceInterval(this.host.progress.seed_id, intent.relation, nextGeneration(), from, upto, piece.map(r => r.values), digests);
      } catch (e) {
        // A live-brain race (a row moved onto a page or chunk the store lacks) fails the whole piece's transaction, so
        // the store keeps its old entries there: the piece is deferred to catch-up whole and those entries are counted.
        const reason = raceReason(errCode(e), String((e as Error)?.message));
        if (!reason) throw this.host.importFailure(intent.relation, e, 'replay');
        try {
          retained += (await this.host.target.relationDigest(this.host.progress.seed_id, intent.relation, from, upto)).rows;
        } catch (re) {
          throw this.host.checkpointFailure('receipt_read', re);
        }
        deferred[reason] = (deferred[reason] ?? 0) + piece.length;
      }
      rows += piece.length;
      this.host.addRows(piece.length); // this run's own progress: a budget stop after it is not a repeat of a stop that moved nothing
      if (part) {
        sum.upserted += part.upserted;
        sum.deleted += part.deleted;
        sum.skipped_older += part.skipped_older;
        sum.displaced += part.displaced;
        sum.dropped += part.dropped;
        sum.unmapped_columns = [...new Set([...sum.unmapped_columns, ...part.unmapped_columns])].sort();
        for (const [kind, n] of Object.entries(part.losses)) sum.losses[kind] = (sum.losses[kind] ?? 0) + n;
      }
      from = upto;
      if (end !== null) save(limit, [...piece[piece.length - 1]!.key]);
    }, { after: saved ? saved.after : intent.cursor_before, limit: saved ? saved.limit : this.host.readLimit, onShrink: (limit, after) => save(limit, after ? [...after] : null) });
    await this.host.opts.faults?.afterReplay?.(intent.relation);
    // What the replay changed outside its interval is the entries the store lost beyond the rows it was given.
    const removed: Record<string, number> = {};
    try {
      for (const name of affected) {
        const now = (await this.host.target.relationDigest(this.host.progress.seed_id, name, null, null)).rows;
        const stored = rows - Object.values(deferred).reduce((x, y) => x + y, 0) + retained; // entries the interval holds now
        const expected = intent.replay!.held[name]! + (name === intent.relation ? stored - intent.replay!.interval : 0);
        removed[name] = Math.max(0, expected - now);
      }
    } catch (e) {
      throw this.host.checkpointFailure('receipt_read', e);
    }
    return { rows, result: sum, removed, deferred, retained };
  }
}
