/**
 * Reads a whole PostgreSQL 17 brain into an ImportDestination while the brain stays in use: a base copy of every copied
 * table (pg17-manifest.ts), then every change committed since, in commit order, from a logical replication slot.
 *
 *   const reader = await Pg17SourceReader.open(url, destination);   // starts or resumes, and ends a finish that was cut short
 *   await reader.copyBase();
 *   await reader.catchUp();      // repeat while the brain is in use
 *   await reader.finish();       // once every writer has stopped
 *
 * How a kill at any point neither loses nor repeats a change:
 * - The slot exists before the first row is read, so every later change is in the stream.
 * - Each row keeps the snapshot it was read under (copied-rows.ts). A change is dropped exactly when that snapshot already
 *   saw its transaction. WAL positions cannot decide this: a commit is in the WAL before snapshots see it.
 * - The destination stores a batch of rows with how far they reach, and a batch of changes with its position. The slot moves
 *   only after that.
 *
 * Errors never hold a row's text or anything taken from the database URL. A source that logs every statement also logs the keys
 * a resumed copy asks for, as it logs the brain's own writes.
 *
 * The slot keeps WAL on the source until `finish` or `discard` drops it. A start that fails removes it at once; a later
 * failure keeps it so the import can go on, and the error says what is on the source and how to remove it.
 *
 * This is not a copy of everything. `ImportEnd.leftOut` and every comparison name what is missing: the tables the manifest leaves
 * out, with their row counts, and data outside the tables of schema public.
 *
 * Anything that writes a copied table's column definitions again ends the import with `schema_changed`, because it can change
 * values the stream does not carry. A new default or statistics target does, and so do VACUUM FULL and CLUSTER of a table that
 * had a column added with a default.
 *
 * The role needs no superuser right and no BYPASSRLS. It needs the REPLICATION attribute, CREATE on the database, USAGE on
 * schema public, and to own the tables or be a member of the role that does; `open` names what is missing.
 */
import { randomBytes } from 'node:crypto';
import postgres from '#postgres';
import { LATEST_VERSION } from '../migrate.ts';
import { withPgTls } from '../pg-tls.ts';
import { DIGEST_SESSION_SETTINGS, quoteIdent } from '../persistence/graduation-digest.ts';
import {
  formatLsn, ImportError, parseLsn,
  type ImportColumn, type ImportDestination, type ImportEnd, type ImportOp, type ImportPlan, type ImportRelation,
  type ImportState, type LeftOut, type SourceLeftovers,
} from './import-destination.ts';
import type { DiffSide } from './canonical-diff.ts';
import { CopiedRows, isCopied, keyAfter, keyEquals, keyOrder, streamedKeyLength } from './copied-rows.ts';
import { checkTables, EXCLUDED_BECAUSE, FLOOR_TABLES, IMPORT_MANIFEST, UNOWNED_SEQUENCES } from './pg17-manifest.ts';
import { decodeTransactions, visibleIn, type WireChange, type WireRelation, type WireTuple } from './pgoutput.ts';

const BOOL = 16;
/** `character`, `inet` and `cidr`: their text in the change stream differs from their text in a query. */
const AMBIGUOUS_TEXT_TYPES = [1042, 869, 650];
/** Changes one decoding call may return before it stops at the next commit; the server buffers them on disk. */
const PEEK_CHANGES = 100_000;

export type ReaderEvent =
  | { kind: 'slot_created' }
  | { kind: 'base_batch'; relation: string; rows: number }
  | { kind: 'relation_done'; relation: string; rows: number }
  /** Changes and position are stored; the slot has not moved yet. */
  | { kind: 'batch_applied'; ops: number; cursor: string }
  | { kind: 'slot_advanced'; cursor: string }
  | { kind: 'completed' };

export interface ReaderOptions {
  /** Rows per base batch, and changes stored together (always whole transactions). */
  batchRows?: number;
  /** How long to wait for transactions that were already open; they decide what the first snapshot may miss. */
  openTransactionTimeoutMs?: number;
  /** How long to wait for a killed reader's backend to let go of the slot. */
  slotBusyTimeoutMs?: number;
  onEvent?: (event: ReaderEvent) => void | Promise<void>;
}

type Row = Record<string, string | null>;
type Tx = postgres.TransactionSql;
const sqlState = (error: unknown): string => String((error as { code?: unknown } | null)?.code ?? '');
const literal = (text: string): string => `'${text.replace(/'/g, "''")}'`;

export class Pg17SourceReader {
  private readonly batchRows: number;
  private readonly openTimeoutMs: number;
  private readonly busyTimeoutMs: number;

  private constructor(
    private readonly sql: postgres.Sql, private readonly destination: ImportDestination, private readonly plan: ImportPlan,
    private readonly options: ReaderOptions,
  ) {
    this.batchRows = options.batchRows ?? 500;
    this.openTimeoutMs = options.openTransactionTimeoutMs ?? 60_000;
    this.busyTimeoutMs = options.slotBusyTimeoutMs ?? 30_000;
  }

  /** Checks the source, then starts an import into an empty destination or resumes the one it holds. */
  static async open(databaseUrl: string, destination: ImportDestination, options: ReaderOptions = {}): Promise<Pg17SourceReader> {
    const sql = connect(databaseUrl);
    try {
      const state = await destination.state();
      const plan = state?.plan ?? await newPlan(sql);
      const reader = new Pg17SourceReader(sql, destination, plan, options);
      if (state) await reader.checkSource(state);
      if (state?.phase === 'complete') { await reader.finish(); return reader; }
      if (state?.phase === 'open') {
        await reader.keepingSlot(async () => {
          await checkRights(sql, plan.publication);
          await reader.checkSlot(parseLsn(state.cursor));
          await transaction(sql, READ, tx => reader.checkSchema(tx));
        });
        return reader;
      }
      if (state) await reader.keepingSlot(() => checkRights(sql));
      else await destination.begin(plan);
      try { await reader.start(); } catch (error) { throw await reader.undoStart(error); }
      return reader;
    } catch (error) {
      await sql.end({ timeout: 5 });
      throw clean(error);
    }
  }

  /**
   * Copies what is not copied yet, all under one snapshot. Every batch is stored with how far it reaches, so a killed copy
   * reads at most its last batch again, also inside a table.
   */
  async copyBase(): Promise<void> {
    const { progress } = await this.openState();
    const pending = this.plan.relations.filter(r => !isCopied(progress.get(r.relation)));
    if (!pending.length) return;
    await this.keepingSlot(() => this.sql.begin(READ, async tx => {
      // The locks come before the snapshot: a TRUNCATE or a table rewrite in between would show this snapshot an empty table.
      await tx.unsafe(`LOCK TABLE ${pending.map(r => tableName(r.relation)).join(', ')} IN ACCESS SHARE MODE`);
      await prepareTransaction(tx);
      await this.checkSchema(tx);
      const snapshot = await currentSnapshot(tx);
      for (const relation of pending) {
        const keyAt = relation.key.map(k => columnIndex(relation, k));
        const reached = progress.get(relation.relation)?.ranges.at(-1)?.through;
        const conditions = [filters.get(relation.relation), reached && keyAfter(relation)].filter(Boolean).map(c => `(${c})`).join(' AND ');
        let rows = 0;
        // Sorting inside keeps large values out of the sort: they become text only as rows are fetched.
        await tx.unsafe(`DECLARE base NO SCROLL CURSOR FOR SELECT ${columnTexts(relation)} FROM (SELECT ${relation.columns.map(c => quoteIdent(c.name)).join(', ')} FROM ${tableName(relation.relation)}
          ${conditions && `WHERE ${conditions}`} ORDER BY ${keyOrder(relation)}) AS ordered`, reached ? [...reached] : []);
        for (let more = true; more;) {
          const batch = (await tx.unsafe(`FETCH ${this.batchRows} FROM base`).values() as unknown as (string | null)[][]).map(values => ({ key: keyAt.map(i => values[i]!), values }));
          more = batch.length === this.batchRows;
          await this.destination.writeBase(relation.relation, batch, { through: more ? batch.at(-1)!.key : null, snapshot });
          rows += batch.length;
          if (batch.length) await this.emit({ kind: 'base_batch', relation: relation.relation, rows });
        }
        await tx.unsafe('CLOSE base');
        await this.emit({ kind: 'relation_done', relation: relation.relation, rows });
      }
    }));
  }

  /** Stores every change committed before this call and returns how many. */
  async catchUp(): Promise<number> {
    const state = await this.openState();
    const unfinished = this.plan.relations.filter(r => !isCopied(state.progress.get(r.relation)));
    if (unfinished.length) throw new ImportError('base_not_complete', `${unfinished.length} relations are not copied yet, ${unfinished[0]!.relation} first`);
    return this.keepingSlot(() => this.follow(state));
  }

  private async follow(state: ImportState): Promise<number> {
    // Written and flushed after every commit made so far, so it marks where this call may stop.
    const target = (await this.sql.unsafe<{ target: string }[]>("SELECT pg_logical_emit_message(false, 'gbrain-import', '', true)::text AS target"))[0]!.target;
    const copied = new Map(this.plan.relations.map(r => [r.relation, new CopiedRows(r, state.progress.get(r.relation)!)]));
    let cursor = parseLsn(state.cursor), applied = 0, waitingSince = 0;
    await this.advanceSlot(cursor);
    for (;;) {
      const before = cursor;
      let transactions = 0, tooEarly = false;
      let ops: ImportOp[] = [];
      const store = async () => {
        await this.destination.apply(ops, formatLsn(cursor));
        applied += ops.length;
        await this.emit({ kind: 'batch_applied', ops: ops.length, cursor: formatLsn(cursor) });
        ops = [];
      };
      await this.whenSlotFree(() => transaction(this.sql, READ, async tx => {
        const snapshot = await currentSnapshot(tx);
        const layouts = new Map<WireRelation, Layout>();
        for await (const change of decodeTransactions(this.peek(tx, target, cursor))) {
          transactions++;
          const end = parseLsn(change.endLsn);
          if (end <= cursor) continue;
          const next: ImportOp[] = [];
          for (const c of change.changes) {
            let layout = layouts.get(c.relation);
            if (!layout) layouts.set(c.relation, layout = this.layout(c.relation));
            const { relation } = layout, rows = copied.get(relation.relation)!;
            for (const op of toOps(layout, c, key => rows.predates(key, change.xid), () => rows.predatesNow(change.xid))) {
              if (!('readAgain' in op)) { next.push(op); continue; }
              // A commit is in the stream before snapshots see it; under one that does not, the row would still look as before.
              if (!visibleIn(snapshot, change.xid)) { tooEarly = true; break; }
              rows.reread(op.readAgain, snapshot);
              next.push({ kind: 'reread', relation: relation.relation, key: op.readAgain, rows: await readRows(tx, relation, op.readAgain), snapshot });
            }
            if (tooEarly) break;
          }
          if (tooEarly) break;
          ops.push(...next);
          cursor = end;
          if (ops.length >= this.batchRows) await store();
        }
      }));
      if (!transactions) break;
      if (cursor > before) {
        await store();
        await this.advanceSlot(cursor);
      } else if (!tooEarly) {
        throw new ImportError('change_out_of_sequence', `the slot repeats changes before ${formatLsn(cursor)}`);
      }
      if (!tooEarly) { waitingSince = 0; continue; }
      waitingSince ||= Date.now();
      if (Date.now() - waitingSince > this.openTimeoutMs) throw new ImportError('transactions_still_open', `a commit in the change stream stayed invisible for more than ${this.openTimeoutMs} ms`);
      await Bun.sleep(100);
    }
    if (parseLsn(target) > cursor) {
      await this.destination.apply([], target);
      await this.advanceSlot(parseLsn(target));
    }
    return applied;
  }

  /**
   * Stores the last changes, records sequences and counters, marks the import complete, drops the slot and seals. Every writer
   * must have stopped. A change that arrives meanwhile fails with `source_not_quiet`, and the import stays resumable; one that
   * arrives after the last look at the stream is missed, and only a comparison shows it.
   */
  async finish(): Promise<void> {
    const state = await this.destination.state();
    if (state?.sealed) return;
    await this.keepingSlot(async () => {
      if (state?.phase !== 'complete') {
        await this.waitForOpenTransactions();
        await this.catchUp();
        const end = await transaction(this.sql, READ, async tx => { await this.checkSchema(tx); return readEnd(tx, this.plan); });
        await this.waitForOpenTransactions();
        const late = await this.catchUp();
        if (late) throw new ImportError('source_not_quiet', `${late} changes arrived while the import was finishing; stop every writer and finish again`);
        await transaction(this.sql, READ, tx => this.checkSchema(tx));
        await this.destination.complete(end);
        await this.emit({ kind: 'completed' });
      }
      await this.dropSlot();
      await this.destination.seal();
    });
  }

  /** Gives the import up: drops the slot and the publication, so the source stops keeping WAL for it. Works on a source `open` refuses. */
  static async discard(databaseUrl: string, destination: ImportDestination, options: ReaderOptions = {}): Promise<void> {
    const state = await destination.state();
    if (!state || state.sealed) return;
    const sql = connect(databaseUrl);
    try {
      const reader = new Pg17SourceReader(sql, destination, state.plan, options);
      await reader.checkSource(state);
      await reader.keepingSlot(() => reader.dropSlot());
    } finally {
      await sql.end({ timeout: 5 });
    }
  }

  async close(): Promise<void> { await this.sql.end({ timeout: 5 }); }

  private async emit(event: ReaderEvent): Promise<void> { await this.options.onEvent?.(event); }

  private async openState(): Promise<ImportState> {
    const state = await this.destination.state();
    if (state?.phase === 'complete') throw new ImportError('already_complete', 'this import is complete');
    if (state?.phase !== 'open') throw new ImportError('bundle_invalid', 'the destination holds no open import');
    return state;
  }

  /** What of this import exists on the source now. */
  private async leftovers(): Promise<SourceLeftovers> {
    try {
      const [row] = await this.sql.unsafe<{ slot: boolean; publication: boolean }[]>(`SELECT EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = $1) AS slot,
        EXISTS (SELECT 1 FROM pg_publication WHERE pubname = $2) AS publication`, [this.plan.slot, this.plan.publication]);
      return leftoversOf(this.plan, row);
    } catch { return leftoversOf(this.plan); /* silent-read-ok: the source does not answer, so both are reported as possibly there and unverified */ }
  }

  /** Refuses another database. When nobody can tell which one this is, the error names what the import may have left. */
  private async checkSource(state: ImportState): Promise<void> {
    try { await checkSameSource(this.sql, this.plan); } catch (error) {
      if (state.sealed || sqlState(error) === 'different_source') throw error;
      throw withLeftovers(error, await this.leftovers());
    }
  }

  /** Runs a step that leaves the slot in place when it fails, and makes the error say so. */
  private async keepingSlot<T>(step: () => PromiseLike<T>): Promise<T> {
    try { return await step(); } catch (error) {
      if (error instanceof ImportError && (error.remains || error.code === 'already_complete' || error.code === 'base_not_complete')) throw error;
      throw withLeftovers(error, await this.leftovers());
    }
  }

  /** Removes what a failed start created. When that fails too, the error names what is left. */
  private async undoStart(error: unknown): Promise<unknown> {
    try { await this.dropSlot(); return error; } catch (cleanup) {
      return withLeftovers(error, await this.leftovers(), `Removing what the start created failed: ${(clean(cleanup) as Error).message}`);
    }
  }

  /** Creates the publication and the slot. A killed earlier start may have left either. */
  private async start(): Promise<void> {
    const deadline = Date.now() + this.busyTimeoutMs;
    let cursor: string;
    for (;;) {
      await this.dropSlot();
      // The publication comes first: decoding looks it up as of the position it decodes.
      await this.sql.begin(async tx => {
        await tx.unsafe(`CREATE PUBLICATION ${quoteIdent(this.plan.publication)} FOR TABLE ${
          this.plan.relations.map(r => `${tableName(r.relation)}${where(r.relation)}`).join(', ')}`);
        const { definition } = await publicationDefinition(tx, this.plan.publication);
        await tx.unsafe(`COMMENT ON PUBLICATION ${quoteIdent(this.plan.publication)} IS ${literal(definition!)}`);
      });
      try {
        const [slot] = await this.sql.begin(async tx => {
          await tx.unsafe(`SET LOCAL statement_timeout = ${this.openTimeoutMs}`);
          return tx.unsafe<{ lsn: string }[]>("SELECT lsn::text FROM pg_create_logical_replication_slot($1, 'pgoutput')", [this.plan.slot]);
        });
        cursor = slot!.lsn;
        break;
      } catch (error) {
        if (sqlState(error) === '57014') throw new ImportError('transactions_still_open', `the slot waited ${this.openTimeoutMs} ms for transactions that were already open`);
        // A killed start's backend is still creating the slot under this name.
        if (sqlState(error) !== '42710' || Date.now() > deadline) throw error;
        await Bun.sleep(200);
      }
    }
    await this.emit({ kind: 'slot_created' });
    await this.waitForOpenTransactions();
    await this.destination.opened(cursor);
  }

  /**
   * Waits until every transaction that has an id now has ended. A commit that is in the WAL but not yet visible has an id
   * below the fresh one, so after the wait each snapshot sees what the slot will not send.
   */
  private async waitForOpenTransactions(): Promise<void> {
    const xid = (await this.sql.unsafe<{ xid: string }[]>('SELECT pg_current_xact_id()::text AS xid'))[0]!.xid;
    const deadline = Date.now() + this.openTimeoutMs;
    for (;;) {
      const xmin = (await this.sql.unsafe<{ xmin: string }[]>('SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS xmin'))[0]!.xmin;
      if (BigInt(xmin) > BigInt(xid)) return;
      if (Date.now() > deadline) throw new ImportError('transactions_still_open', `transaction ${xmin} was open for more than ${this.openTimeoutMs} ms`);
      await Bun.sleep(100);
    }
  }

  /** The changes after the slot's position, which must not have passed `cursor`: another import from a copy of the bundle could move it. */
  private async *peek(tx: Tx, target: string, cursor: bigint): AsyncGenerator<Uint8Array> {
    await tx.unsafe(`DECLARE changes NO SCROLL CURSOR FOR SELECT data FROM pg_logical_slot_peek_binary_changes(${literal(this.plan.slot)}, ${literal(target)}, ${PEEK_CHANGES},
      'proto_version', '1', 'publication_names', ${literal(this.plan.publication)})`);
    for (let checked = false; ; checked = true) {
      const batch = await tx.unsafe<{ data: Uint8Array }[]>(`FETCH ${this.batchRows} FROM changes`);
      // The first fetch decodes everything, so a slot that is still in place after it was in place for all of it.
      if (!checked) await this.checkSlot(cursor, tx);
      for (const { data } of batch) yield data;
      if (batch.length < this.batchRows) break;
    }
    await tx.unsafe('CLOSE changes');
  }

  /** Returns the slot's position. The slot must exist, hold its WAL and not be past what the destination stored. */
  private async checkSlot(cursor: bigint, sql: Pick<Tx, 'unsafe'> = this.sql): Promise<bigint> {
    const [slot] = await sql.unsafe<Row[]>(`SELECT s.confirmed_flush_lsn::text AS confirmed, s.wal_status, s.invalidation_reason,
        (SELECT p.oid::text FROM pg_publication p WHERE p.pubname = $2) AS publication
      FROM pg_replication_slots s WHERE s.slot_name = $1`, [this.plan.slot, this.plan.publication]);
    if (!slot || !slot.publication || !slot.confirmed || slot.wal_status === 'lost') {
      const why = !slot ? 'does not exist' : !slot.publication ? 'has no publication' : 'no longer holds the changes since the last run';
      throw new ImportError('slot_lost', `replication slot ${this.plan.slot} ${why}; discard this import and start a new one`);
    }
    const confirmed = parseLsn(slot.confirmed);
    if (confirmed > cursor) {
      throw new ImportError('slot_ahead_of_destination', `the source already dropped changes up to ${slot.confirmed}, but the destination ends at ${formatLsn(cursor)}`);
    }
    return confirmed;
  }

  private async advanceSlot(cursor: bigint): Promise<void> {
    if (await this.checkSlot(cursor) === cursor) return;
    await this.whenSlotFree(() => transaction(this.sql, '', tx => tx.unsafe('SELECT pg_replication_slot_advance($1, $2::text::pg_lsn)', [this.plan.slot, formatLsn(cursor)])));
    await this.emit({ kind: 'slot_advanced', cursor: formatLsn(cursor) });
  }

  private async dropSlot(): Promise<void> {
    await this.whenSlotFree(() => this.sql.unsafe('SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = $1', [this.plan.slot]));
    await this.sql.unsafe(`DROP PUBLICATION IF EXISTS ${quoteIdent(this.plan.publication)}`);
  }

  /** A killed reader's backend keeps the slot until it notices that its client is gone. */
  private async whenSlotFree<T>(fn: () => PromiseLike<T>): Promise<T> {
    const deadline = Date.now() + this.busyTimeoutMs;
    for (;;) {
      try { return await fn(); } catch (error) {
        if (sqlState(error) !== '55006') throw error;
        if (Date.now() > deadline) throw new ImportError('slot_busy', `another connection has used replication slot ${this.plan.slot} for ${this.busyTimeoutMs} ms`);
        await Bun.sleep(200);
      }
    }
  }

  /** The source must still have the tables, columns and publication the import began with. */
  private async checkSchema(tx: Tx): Promise<void> {
    const version = (await tx.unsafe<Row[]>("SELECT value AS version FROM public.config WHERE key = 'version'"))[0]!.version;
    if (Number(version) !== this.plan.source.schemaVersion) throw new ImportError('schema_changed', `the source went from schema version ${this.plan.source.schemaVersion} to ${versionText(version)}`);
    const live = new Map((await readRelations(tx)).map(r => [r.relation, r]));
    for (const relation of this.plan.relations) {
      const now = live.get(relation.relation);
      if (!now || JSON.stringify([now.columns, now.key]) !== JSON.stringify([relation.columns, relation.key])) {
        throw new ImportError('schema_changed', `the columns or key of ${relation.relation} changed since the import began, or VACUUM FULL, CLUSTER or ALTER TABLE wrote its definition again; discard this import, start a new one and run none of these until it is finished`);
      }
    }
    // An altered publication may have left changes out of the stream, even when it was put back since.
    const { definition, recorded } = await publicationDefinition(tx, this.plan.publication);
    if (!definition || definition !== recorded) throw new ImportError('slot_lost', `publication ${this.plan.publication} is gone or was altered, so changes may be missing; discard this import and start a new one`);
  }

  private layout(wire: WireRelation): Layout {
    const relation = wire.schema === 'public' ? this.plan.relations.find(r => r.relation === wire.name) : undefined;
    if (!relation) throw new ImportError('unsupported_message', `the change stream carries ${wire.schema}.${wire.name}, which is not copied`);
    const at = relation.columns.map(c => wire.columns.findIndex(w => w.name === c.name && w.typeOid === c.typeOid && w.typmod === c.typmod));
    if (wire.columns.length !== relation.columns.filter(c => !c.generated).length || relation.columns.some((c, i) => !c.generated && at[i] === -1)) throw new ImportError('schema_changed', `the columns of ${wire.name} changed since the import began`);
    return { relation, at, keyAt: relation.key.slice(0, streamedKeyLength(relation)).map(k => columnIndex(relation, k)) };
  }
}

/** Where each planned column sits in the stream's tuples, and where each streamed key column sits among the planned columns. */
interface Layout { relation: ImportRelation; at: readonly number[]; keyAt: readonly number[] }

/**
 * What a change means for the stored rows; nothing when their snapshots already saw it. `predates` says whether the row under
 * a key is older than the change. A key change touches two keys, which may have been read under different snapshots.
 */
function toOps(layout: Layout, change: WireChange, predates: (key: readonly string[]) => boolean, predatesNow: () => (key: readonly string[]) => boolean): (ImportOp | { readAgain: readonly string[] })[] {
  const { relation, at, keyAt } = layout;
  const { columns } = relation, name = relation.relation;
  if (change.kind === 'truncate') return [{ kind: 'truncate', relation: name, affects: predatesNow() }];
  const read = (tuple: WireTuple) => at.map((from, i) => {
    const value = tuple[from];
    return columns[i]!.typeOid === BOOL && typeof value === 'string' ? (value === 't' ? 'true' : 'false') : value;
  });
  const keyOf = (values: readonly (string | null | undefined)[]) => keyAt.map(i => {
    const value = values[i];
    if (typeof value !== 'string') throw new ImportError('unsupported_message', `a change to ${name} carries no key`);
    return value;
  });
  const old = change.kind !== 'insert' && change.old ? read(change.old) : undefined;
  const row = change.kind === 'delete' ? undefined : read(change.row);
  if (row && old) for (const i of keyAt) if (row[i] === undefined) row[i] = old[i];
  const key = row && keyOf(row);
  const oldKey = old ? keyOf(old) : change.kind === 'update' ? key : undefined;
  const removes = oldKey && predates(oldKey), adds = key && predates(key);
  // The change names all rows that share the streamed key, so only the source can say which one it means.
  if (keyAt.length < relation.key.length) {
    const same = removes && adds && oldKey.join('\0') === key.join('\0');
    return [...(removes ? [{ readAgain: oldKey }] : []), ...(adds && !same ? [{ readAgain: key }] : [])];
  }
  if (removes && !adds) return [{ kind: 'delete', relation: name, key: oldKey }];
  if (!adds) return [];
  if (removes) {
    return [{
      kind: 'update', relation: name, oldKey, key,
      values: row!.map(v => v ?? null), unchanged: columns.filter((_, i) => row![i] === undefined).map(c => c.name),
    }];
  }
  // The row is new under this key. The stream leaves out large values that did not change, and no stored row has them.
  if (row!.includes(undefined)) return [{ readAgain: key }];
  return [{ kind: 'insert', relation: name, key, values: row as (string | null)[] }];
}

/** What of an import is on the source. Without `found` nobody could look, so both may be. */
function leftoversOf({ slot, publication }: ImportPlan, found?: { slot: boolean; publication: boolean }): SourceLeftovers {
  const { slot: hasSlot, publication: hasPublication } = found ?? { slot: true, publication: true };
  return {
    slot: hasSlot ? slot : null, publication: hasPublication ? publication : null, verified: found !== undefined,
    remove: [
      ...(hasSlot ? [`SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = ${literal(slot)};`] : []),
      ...(hasPublication ? [`DROP PUBLICATION IF EXISTS ${quoteIdent(publication)};`] : []),
    ],
  };
}

const CONNECTION_HINTS: Record<string, string> = {
  ENOTFOUND: 'its host name was not found', ECONNREFUSED: 'nothing accepts connections at its address', CONNECT_TIMEOUT: 'it did not answer in time',
  '28000': 'it refused the user', '28P01': 'it refused the user name or password', '3D000': 'it has no database of that name',
};

/**
 * The error without what the driver puts into it: a statement's parameters can hold a row's key, and a failed connection
 * names a host, port, user, database or option. Those come from the URL, where a mistake can put a piece of the password there.
 */
function clean(error: unknown): unknown {
  if (!(error instanceof Error) || error instanceof ImportError) return error;
  const code = sqlState(error);
  if ('address' in error || 'hostname' in error || 'host' in error || (error as { severity?: unknown }).severity === 'FATAL') {
    return Object.assign(new Error(['the connection to the source failed', CONNECTION_HINTS[code]].filter(Boolean).join(': ') + ` (${code})`), { code });
  }
  if (!('parameters' in error)) return error;
  return Object.assign(new Error(error.message), { name: error.name, stack: error.stack, code });
}

/** Adds what is left on the source, and how to remove it, to an error that ends a step. */
function withLeftovers(failure: unknown, remains: SourceLeftovers, note?: string): ImportError {
  const error = clean(failure);
  const [code, message] = error instanceof ImportError ? [error.code, error.message.slice(error.code.length + 2)] : ['interrupted' as const, (error as Error).message];
  const lines = [message, ...(note ? [note] : [])];
  const names = [remains.slot && `replication slot ${remains.slot}, which keeps WAL until it is dropped`, remains.publication && `publication ${remains.publication}`].filter(Boolean);
  if (names.length) lines.push(`The source ${remains.verified ? 'still has' : 'could not be asked and may still have'} ${names.join(', and ')}. To give the import up, discard it or run:`, ...remains.remove.map(statement => `  ${statement}`));
  return new ImportError(code, lines.join('\n'), { cause: error, ...(names.length ? { remains } : {}) });
}

const READ = 'ISOLATION LEVEL REPEATABLE READ READ ONLY';
const tableName = (relation: string): string => `public.${quoteIdent(relation)}`;
const filters = new Map(IMPORT_MANIFEST.map(e => [e.table, e.rowFilter]));
const where = (relation: string): string => { const filter = filters.get(relation); return filter ? ` WHERE (${filter})` : ''; };
/** The version is a row of `config`, so anything but a number stays out of the message. */
const versionText = (version: string | null | undefined): string => (/^\d{1,9}$/.test(version ?? '') ? version! : 'unknown (not a number)');
const columnIndex = (relation: ImportRelation, name: string): number => relation.columns.findIndex(c => c.name === name);

/**
 * `row_security = off` makes a policy that would hide rows an error instead of a short copy. The database or the URL can set
 * another encoding, which would damage text on both sides of a comparison alike.
 */
async function prepareTransaction(tx: Tx): Promise<void> {
  await tx.unsafe(DIGEST_SESSION_SETTINGS);
  await tx.unsafe("SELECT set_config('row_security','off',true), set_config('client_encoding','UTF8',true), set_config('standard_conforming_strings','on',true), set_config('statement_timeout','0',true), set_config('idle_in_transaction_session_timeout','0',true), set_config('transaction_timeout','0',true)");
}

const columnTexts = (relation: ImportRelation): string => relation.columns.map(c => `${quoteIdent(c.name)}::text`).join(', ');
const currentSnapshot = async (tx: Tx): Promise<string> =>
  (await tx.unsafe<{ snapshot: string }[]>('SELECT pg_current_snapshot()::text AS snapshot'))[0]!.snapshot;

/**
 * A digest of what the publication sends, and the one its creation recorded as its comment. Every ALTER PUBLICATION writes
 * the row it touches again, so the row versions tell an altered publication from an untouched one.
 */
async function publicationDefinition(tx: Tx, publication: string): Promise<{ definition: string | null; recorded: string | null }> {
  const [row] = await tx.unsafe<{ definition: string; recorded: string | null }[]>(`SELECT obj_description(p.oid, 'pg_publication') AS recorded,
      md5(concat_ws(' ', p.oid, p.xmin, (SELECT string_agg(concat_ws(' ', r.oid, r.xmin), ',' ORDER BY r.oid) FROM pg_publication_rel r WHERE r.prpubid = p.oid),
        (SELECT string_agg(n.oid::text, ',' ORDER BY n.oid) FROM pg_publication_namespace n WHERE n.pnpubid = p.oid))) AS definition
    FROM pg_publication p WHERE p.pubname = $1`, [publication]);
  return row ?? { definition: null, recorded: null };
}

async function readRows(tx: Tx, relation: ImportRelation, key: readonly string[]): Promise<{ key: string[]; values: (string | null)[] }[]> {
  const rows = await tx.unsafe(`SELECT ${columnTexts(relation)} FROM ${tableName(relation.relation)} WHERE ${keyEquals(relation, key.length)}`, [...key]).values() as unknown as (string | null)[][];
  return rows.map(values => ({ key: relation.key.map(k => values[columnIndex(relation, k)]!), values }));
}

async function transaction<T>(sql: postgres.Sql, mode: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return await sql.begin(mode, async tx => { await prepareTransaction(tx); return fn(tx); }) as T;
}

/**
 * The driver, the URL standard and people disagree on where a password with an `@`, `/`, `?` or `#` ends, so the rest of it can
 * become the host. A port the driver cannot use throws where nobody can catch it.
 */
function isReadable(databaseUrl: string): boolean {
  const [, authority, rest] = /^postgres(?:ql)?:\/\/([^/?#]*)(.*)$/is.exec(databaseUrl) ?? [];
  if (authority === undefined || rest!.includes('@') || authority.split('@').length > 2) return false;
  const ports = authority.slice(authority.indexOf('@') + 1).split(',').map(host => /:([^:\]]*)$/.exec(host)?.[1]);
  return ports.every(port => !port || /^\d+$/.test(port) && Number(port) > 0 && Number(port) < 65536);
}

function connect(databaseUrl: string): postgres.Sql {
  const unreadable = new ImportError('invalid_url', 'the database URL cannot be read, or an option in it cannot be used; special characters in its password must be percent-encoded, an @ as %40');
  if (!isReadable(databaseUrl)) throw unreadable;
  try {
    return postgres(databaseUrl, withPgTls(databaseUrl, {
      max: 1, prepare: false, connect_timeout: 30, idle_timeout: 0, max_lifetime: null, onnotice: () => {},
      connection: { application_name: 'gbrain-import' },
    }));
  } catch { /* its error can carry the whole URL, password included */ throw unreadable; }
}

async function readIdentity(sql: postgres.Sql): Promise<{ systemIdentifier: string; database: string }> {
  const [row] = await sql.unsafe<Row[]>('SELECT system_identifier::text AS system, current_database() AS database FROM pg_control_system()');
  return { systemIdentifier: row!.system!, database: row!.database! };
}

async function checkSameSource(sql: postgres.Sql, { source }: ImportPlan): Promise<void> {
  const { systemIdentifier, database } = await readIdentity(sql);
  if (systemIdentifier === source.systemIdentifier && database === source.database) return;
  throw new ImportError('different_source', `this import began from database ${source.database} on server ${source.systemIdentifier}, not ${database} on ${systemIdentifier}`);
}

async function newPlan(sql: postgres.Sql): Promise<ImportPlan> {
  const [server] = await sql.unsafe<Row[]>("SELECT current_setting('server_version_num') AS version, current_setting('wal_level') AS wal_level");
  const serverVersion = Number(server!.version);
  if (serverVersion < 170000) throw new ImportError('server_too_old', `the source runs PostgreSQL ${Math.floor(serverVersion / 10000)}; the import needs 17 or newer`);
  if (server!.wal_level !== 'logical') throw new ImportError('logical_decoding_off', `the source has wal_level = ${server!.wal_level}; set it to logical and restart the server`);
  await checkRights(sql);
  const [brain] = await sql.unsafe<Row[]>(`SELECT (SELECT value FROM public.config WHERE key = 'version') AS schema,
    (SELECT brain_id::text FROM public.persistence_brain WHERE singleton = 1) AS id`);
  const schemaVersion = Number(brain!.schema);
  if (schemaVersion !== LATEST_VERSION) throw new ImportError('schema_version_mismatch', `the source has schema version ${versionText(brain!.schema)}; this build reads version ${LATEST_VERSION}`);
  const name = `gbrain_import_${randomBytes(6).toString('hex')}`;
  return {
    source: { ...await readIdentity(sql), brainId: brain!.id!, schemaVersion, serverVersion },
    slot: name, publication: name, relations: await transaction(sql, READ, readRelations),
  };
}

/**
 * Refuses a role that could not finish the import, naming every missing right. A policy that hides rows shows up here too:
 * without this check the role would see no settings row and the brain would look like one of another version.
 * `publication` is the one a started import created; without it the role must be able to create one.
 */
async function checkRights(sql: postgres.Sql, publication?: string): Promise<void> {
  const [role] = await sql.unsafe<{ name: string; database: string; replication: boolean; creates: boolean; uses: boolean; publishes: boolean | null }[]>(`
    SELECT current_user AS name, current_database() AS database, rolsuper OR rolreplication AS replication,
      has_database_privilege(current_database(), 'CREATE') AS creates, has_schema_privilege('public', 'USAGE') AS uses,
      (SELECT pg_has_role(pubowner, 'USAGE') FROM pg_publication WHERE pubname = $1) AS publishes
    FROM pg_roles WHERE rolname = current_user`, [publication ?? null]);
  const read = IMPORT_MANIFEST.filter(e => e.engines.postgres).map(e => e.table);
  const copied = new Set(IMPORT_MANIFEST.filter(e => e.copied).map(e => e.table));
  const tables = await sql.unsafe<{ name: string; owned: boolean; selects: boolean; hidden: boolean }[]>(`
    SELECT relname AS name, pg_has_role(relowner, 'USAGE') AS owned, has_table_privilege(oid, 'SELECT') AS selects, row_security_active(oid) AS hidden
    FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'S') AND (relkind = 'S' AND relname = ANY($2::text[]) OR relkind = 'r' AND relname = ANY($1::text[]))
    ORDER BY relname COLLATE "C"`, [read, await readSequences(sql, [...copied, ...FLOOR_TABLES])]);
  const { name, database, replication, creates, uses, publishes } = role!;
  const me = quoteIdent(name);
  const some = (rows: { name: string }[]) => `${rows.slice(0, 3).map(r => r.name).join(', ')}${rows.length > 3 ? ` and ${rows.length - 3} more` : ''}`;
  const missing: string[] = [];
  if (!replication) missing.push(`the REPLICATION attribute: ALTER ROLE ${me} REPLICATION`);
  if (!uses) missing.push(`USAGE on schema public: GRANT USAGE ON SCHEMA public TO ${me}`);
  if (publication === undefined && !creates) missing.push(`CREATE on the database, for the publication: GRANT CREATE ON DATABASE ${quoteIdent(database)} TO ${me}`);
  if (publishes === false) missing.push(`membership in the role that started this import and owns publication ${publication}`);
  const [foreign, unreadable, hidden] = [tables.filter(t => publication === undefined && copied.has(t.name) && !t.owned), tables.filter(t => !t.selects), tables.filter(t => t.hidden)];
  if (foreign.length) missing.push(`ownership of the copied tables, directly or as a member of the owner role: ${some(foreign)}`);
  if (unreadable.length) missing.push(`SELECT on ${some(unreadable)}`);
  if (hidden.length) missing.push(`a way past row-level security, as the owner of a table without FORCE ROW LEVEL SECURITY or with BYPASSRLS: ${some(hidden)}`);
  if (missing.length) throw new ImportError('missing_rights', `role ${name} cannot ${publication === undefined ? 'start' : 'continue'} an import. It needs\n  - ${missing.join('\n  - ')}`);
}

/** The copied relations as the source has them, or an error when one is missing or cannot be followed, or a table is not in the manifest. */
async function readRelations(tx: Tx): Promise<ImportRelation[]> {
  const all = await tx.unsafe<{ name: string; kind: string; identity: string; persistence: string; family: string | null; key: string[] | null; columns: (Omit<ImportColumn, 'generated'> & { generated: boolean })[] | null }[]>(`
    SELECT c.relname AS name, c.relkind::text AS kind, c.relreplident::text AS identity, c.relpersistence::text AS persistence,
      (SELECT string_agg(CASE c.oid WHEN h.inhparent THEN h.inhrelid ELSE h.inhparent END::regclass::text, ', ') FROM pg_inherits h WHERE c.oid IN (h.inhparent, h.inhrelid)) AS family,
      (SELECT array_agg(a.attname::text ORDER BY k.n) FROM pg_index i, unnest(i.indkey) WITH ORDINALITY AS k(attnum, n), pg_attribute a
        WHERE i.indrelid = c.oid AND i.indisprimary AND a.attrelid = c.oid AND a.attnum = k.attnum) AS key,
      (SELECT jsonb_agg(jsonb_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod), 'typeOid', a.atttypid::bigint, 'typmod', a.atttypmod, 'version', concat_ws('/', a.attnum, a.xmin), 'generated', a.attgenerated <> '') ORDER BY a.attname COLLATE "C")
        FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND (a.attgenerated = '' OR EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)))) AS columns
    FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'f')`);
  const tables = all.filter(t => t.kind === 'r');
  const { missing } = checkTables(tables.map(t => t.name), 'postgres');
  if (missing.length) throw new ImportError('tables_missing', `the source has no ${missing.join(', ')}`);
  const { unclassified } = checkTables(all.map(t => t.name), 'postgres');
  if (unclassified.length) throw new ImportError('tables_unknown', `this build does not know the tables ${unclassified.join(', ')}, so the import would leave them out; move them out of schema public if they are not part of the brain`);
  const byName = new Map(tables.map(t => [t.name, t]));
  return IMPORT_MANIFEST.filter(e => e.copied && e.engines.postgres).map(({ table }) => {
    const t = byName.get(table)!;
    const problem = !t.key ? 'has no primary key' : t.family ? `shares its rows with ${t.family} through table inheritance` : t.persistence !== 'p' ? 'is not logged' : t.identity !== 'd' && t.identity !== 'f' ? 'does not log its primary key'
      : t.columns!.find(c => AMBIGUOUS_TEXT_TYPES.includes(c.typeOid)) ? 'has a character, inet or cidr column'
      : t.key.slice(0, -1).some(k => t.columns!.find(c => c.name === k)!.generated) ? 'has a generated key column that is not the last' : null;
    if (problem) throw new ImportError('table_not_replicable', `${table} ${problem}`);
    return { relation: table, key: t.key!, columns: t.columns!.map(({ name, type, typeOid, typmod, version, generated }) => ({ name, type, typeOid, typmod, version, ...(generated ? { generated } : {}) })) };
  });
}

/** The sequences these tables own and the ones no column does. */
async function readSequences(sql: Pick<Tx, 'unsafe'>, tables: string[]): Promise<string[]> {
  const owned = await sql.unsafe<{ name: string }[]>(`SELECT s.relname AS name FROM pg_class s
    JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = s.oid AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
    JOIN pg_class t ON t.oid = d.refobjid WHERE s.relkind = 'S' AND s.relnamespace = 'public'::regnamespace AND t.relname = ANY($1::text[])`, [tables]);
  return [...new Set([...owned.map(o => o.name), ...UNOWNED_SEQUENCES])].sort();
}

async function readEnd(tx: Tx, plan: ImportPlan): Promise<ImportEnd> {
  const names = await readSequences(tx, plan.relations.map(r => r.relation));
  const sequences = await tx.unsafe<{ name: string; lastValue: string; isCalled: boolean }[]>(names
    .map(n => `SELECT ${literal(n)} AS name, last_value::text AS "lastValue", is_called AS "isCalled" FROM ${tableName(n)}`).join(' UNION ALL '));
  const floors: Record<string, Row[]> = {};
  for (const table of FLOOR_TABLES) {
    const rows = await tx.unsafe<{ row: Row }[]>(`SELECT (SELECT jsonb_object_agg(key, value) FROM jsonb_each_text(to_jsonb(t))) AS row FROM ${tableName(table)} t`);
    floors[table] = rows.map(r => r.row);
  }
  return { sequences: sequences.map(({ name, lastValue, isCalled }) => ({ name, lastValue, isCalled })), floors, leftOut: await readLeftOut(tx) };
}

/**
 * What the import leaves out. `readRelations` refuses a table of schema public that is not in the manifest. A database on managed
 * hosting has schemas of its own, so naming those is right where refusing would shut it out.
 */
async function readLeftOut(tx: Tx): Promise<LeftOut[]> {
  const excluded = IMPORT_MANIFEST.filter(e => e.engines.postgres && (!e.copied || e.rowFilter));
  const counts = await tx.unsafe<{ name: string; rows: string }[]>(excluded.map(e => `SELECT ${literal(e.table)} AS name, count(*)::text AS rows FROM ${tableName(e.table)}${e.copied ? ` WHERE NOT (${e.rowFilter})` : ''}`).join(' UNION ALL '));
  const rowsOf = new Map(counts.map(c => [c.name, Number(c.rows)]));
  const unsupported = await tx.unsafe<{ name: string; rows: string | null }[]>(`
    SELECT CASE c.relkind WHEN 'm' THEN 'materialized view ' WHEN 'S' THEN 'sequence ' ELSE 'table ' END || format('%I.%I', n.nspname, c.relname) AS name, NULL AS rows
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(toast|temp)'
      AND (c.relkind IN ('r', 'p', 'f') AND n.nspname <> 'public' OR c.relkind = 'm'
        OR c.relkind = 'S' AND NOT (n.nspname = 'public' AND c.relname = ANY($1::text[]))
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')))
    UNION ALL SELECT 'large objects', count(*)::text FROM pg_largeobject_metadata HAVING count(*) > 0
    ORDER BY 1`, [[...UNOWNED_SEQUENCES]]);
  return [
    ...excluded.map(e => ({
      name: e.copied ? `${e.table} (rows of the running engine)` : e.table, state: 'excluded' as const,
      reason: EXCLUDED_BECAUSE[e.disposition === 'rebuildable' ? 'rebuildable' : 'retired'], rows: rowsOf.get(e.table)!,
    })),
    ...unsupported.map(u => ({ name: u.name, state: 'unsupported' as const, reason: 'an import copies only tables of a brain in schema public', rows: u.rows === null ? null : Number(u.rows) })),
  ];
}

/** The copied relations of a Postgres database as one side of canonicalDiff, all read under one snapshot. */
export async function withPostgresSide<T>(databaseUrl: string, fn: (side: DiffSide) => Promise<T>): Promise<T> {
  const sql = connect(databaseUrl);
  try {
    const tables = (await transaction(sql, READ, readRelations)).map(r => tableName(r.relation));
    return await sql.begin(READ, async tx => {
      // Before the snapshot, as in `copyBase`: a TRUNCATE in between would hide rows from a snapshot that should see them.
      await tx.unsafe(`LOCK TABLE ${tables.join(', ')} IN ACCESS SHARE MODE`);
      await prepareTransaction(tx);
      const version = (await tx.unsafe<{ version: string }[]>("SELECT 'PostgreSQL ' || current_setting('server_version') AS version"))[0]!.version;
      const relations = await readRelations(tx);
      return fn({ engine: version, relations, leftOut: await readLeftOut(tx), rows: relation => orderedRows(tx, relations.find(r => r.relation === relation)!) });
    }) as T;
  } catch (error) { throw clean(error);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function* orderedRows(tx: Tx, relation: ImportRelation): AsyncGenerator<{ key: string[]; values: (string | null)[] }> {
  const keyAt = relation.key.map(k => columnIndex(relation, k));
  // As in `copyBase`, the sort works on stored rows, so large values stay out of it: a sort of their texts can fill the source's disk.
  await tx.unsafe(`DECLARE side NO SCROLL CURSOR FOR SELECT ${columnTexts(relation)} FROM (SELECT ${relation.columns.map(c => quoteIdent(c.name)).join(', ')} FROM ${tableName(relation.relation)}${where(relation.relation)}
    ORDER BY ${relation.key.map(k => `${quoteIdent(k)}::text COLLATE "C"`).join(', ')}) AS ordered`);
  try {
    for (;;) {
      const batch = await tx.unsafe('FETCH 500 FROM side').values() as unknown as (string | null)[][];
      for (const values of batch) yield { key: keyAt.map(i => values[i]!), values };
      if (batch.length < 500) return;
    }
  } finally {
    await tx.unsafe('CLOSE side');
  }
}
