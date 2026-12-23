/**
 * Message, event, result and upstream-lease half of the SQLite relay store.
 *
 * Every row is keyed by `child_id` first, so a query for one child cannot
 * name another child's message, thread, event or result: a foreign id and a
 * missing id take the same code path and return the same "not found".
 * Writes run in short `BEGIN IMMEDIATE` transactions; listeners are told
 * only after the commit succeeds.
 */
import type { Database, Statement } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { CRISIS_ALERT_INTENT } from './parent-card-intents.ts';
import { relaySanitize } from './sanitize.ts';
import { RelayStoreSecurityError } from './store-sqlite-open.ts';
import type {
  CreateRelayMessageInput,
  CreateRelayMessageOutcome,
  RelayAwaitingParentCursor,
  RelayCancelOutput,
  RelayEvent,
  RelayHistoryOutput,
  RelayAnyIntentName,
  RelayReconcilerRecord,
  RelayMessageKind,
  RelayMessageRecord,
  RelayMessageStatus,
  RelayPollOutput,
  RelayResultOutput,
  RelaySendOutput,
  RelayUpstreamRespondInput,
  RelayUpstreamWorkItem,
  RelayVideoPermissionAuditInput,
} from './types.ts';
import { hasExpired } from './types.ts';

export const RELAY_MAX_ACTIVE_MESSAGES_PER_CHILD = 200;
export const RELAY_MAX_MESSAGES_PER_CHILD_PER_DAY = 5000;
export const RELAY_CHANNEL_REQUESTS_PER_DAY = 10;
/** An expired token works for alerts until someone revokes it, so what it can send is bounded: by then the parent has had this many in an hour. */
export const RELAY_ALERTS_PER_EXPIRED_TOKEN_PER_HOUR = 20;
export const RELAY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const RELAY_MAX_RESULT_PARTS = 256;

const DAY_MS = 24 * 60 * 60 * 1000;
const CHANNEL_REQUEST_INTENT = 'bobochang.youtube.channel_request.v1';
/** A safety alert has no age limit until it was handed over: it stays saved, and keeps being tried, however long the parent's side is down. */
const UNDELIVERED_ALERT_SQL = `(intent IS '${CRISIS_ALERT_INTENT}' AND status IN ('queued', 'dispatched'))`;
const isUndeliveredAlert = (row: MessageRow): boolean => row.intent === CRISIS_ALERT_INTENT && (row.status === 'queued' || row.status === 'dispatched');
/** How long the parent has to answer an alert from the moment it is handed over, whatever time the device gave it. */
const ALERT_ANSWER_MS = 7 * DAY_MS;
/** Kept this much longer than the card says, so an answer given at the last minute can still pass its undo time. */
const ALERT_SETTLE_MS = DAY_MS;
/** Safety alerts are leased before anything else, so a backlog of ordinary cards never holds one up. A failed attempt puts a message behind the ones waiting by then, so neither cards that keep failing nor new ones ever hold up another for good. */
const LEASE_ORDER_SQL = `(intent IS '${CRISIS_ALERT_INTENT}') DESC, updated_at, rowid`;
const ACTIVE_SQL = `status IN ('queued', 'dispatched', 'awaiting_parent')`;
const TERMINAL = new Set<RelayMessageStatus>(['answered', 'failed', 'expired', 'cancelled']);
const NEVER_LEASED = '1970-01-01T00:00:00.000Z';
const BUSY_RETRIES = 5;
const MESSAGE_COLUMNS =
  'child_id, message_id, op_id, queue_id, thread_id, lane, device_id, kind, intent, payload_json, text, request_hash, status, ' +
  'response_json, result_ref, result_parts, lease_epoch, lease_expires_at, channel_title, created_at, expires_at';
const EVENT_COLUMNS = 'seq, message_id, thread_id, lane, status, kind, intent, payload_json, text, result_ref, result_parts, created_at';

interface MessageRow {
  child_id: string;
  message_id: string;
  op_id: string;
  queue_id: string;
  thread_id: string;
  lane: string;
  device_id: string;
  kind: RelayMessageKind;
  intent: RelayAnyIntentName | null;
  payload_json: string | null;
  text: string | null;
  request_hash: string;
  status: RelayMessageStatus;
  response_json: string | null;
  result_ref: string | null;
  result_parts: number | null;
  lease_epoch: number;
  lease_expires_at: string | null;
  channel_title: string | null;
  created_at: string;
  expires_at: string;
}

interface EventRow {
  seq: number;
  message_id: string;
  thread_id: string;
  lane: string;
  status: RelayMessageStatus;
  kind: RelayMessageKind;
  intent: string | null;
  payload_json: string | null;
  text: string | null;
  result_ref: string | null;
  result_parts: number | null;
  created_at: string;
}

interface EventBody {
  payload_json?: string | null;
  text?: string | null;
  result_ref?: string | null;
  result_parts?: number | null;
}

export const isoAt = (ms: number): string => new Date(ms).toISOString();
const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, Math.floor(Number.isFinite(value) ? value : min)));
const seqOf = (raw: string | undefined, fallback: number): number => (raw !== undefined && /^\d{1,15}$/.test(raw) ? Number(raw) : fallback);

function parseObject(json: string | null): Record<string, unknown> | null {
  if (json === null) return null;
  const value: unknown = JSON.parse(json);
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function isBusy(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return e?.code === 'SQLITE_BUSY' || /database is locked/i.test(String(e?.message ?? ''));
}

function sendOutput(row: MessageRow): RelaySendOutput {
  return {
    message_id: row.message_id,
    thread_id: row.thread_id,
    lane: row.lane,
    status: row.status,
    response: parseObject(row.response_json),
    result_ref: row.result_ref,
    result_parts: row.result_parts,
  };
}

function workItem(row: MessageRow): RelayUpstreamWorkItem {
  return {
    op_id: row.op_id,
    queue_id: row.queue_id,
    message_id: row.message_id,
    thread_id: row.thread_id,
    lane: row.lane,
    child_id: row.child_id,
    device_id: row.device_id,
    kind: row.kind,
    intent: row.intent,
    payload: parseObject(row.payload_json),
    text: row.text,
    status: row.status,
    lease_epoch: row.lease_epoch,
    lease_expires_at: row.lease_expires_at ?? NEVER_LEASED,
    created_at: row.created_at,
    expires_at: row.expires_at,
    channel_title: row.channel_title,
  };
}

function toEvent(row: EventRow): RelayEvent {
  return {
    event_id: `evt_${row.seq}`,
    message_id: row.message_id,
    thread_id: row.thread_id,
    lane: row.lane,
    status: row.status,
    kind: row.kind,
    intent: row.intent,
    payload: parseObject(row.payload_json),
    text: row.text,
    result_ref: row.result_ref,
    result_parts: row.result_parts,
    created_at: row.created_at,
  };
}

export class SqliteRelayMessages {
  protected readonly db: Database;
  private readonly statements = new Map<string, Statement>();
  private readonly childListeners = new Map<string, Set<() => void>>();
  private readonly workListeners = new Set<() => void>();
  private inTx = false;
  private touchedChildren = new Set<string>();
  private workAdded = false;
  private lastPruneMs = 0;

  constructor(db: Database) {
    this.db = db;
  }

  protected stmt(sql: string): Statement {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private begin(): void {
    for (let attempt = 0; ; attempt++) {
      try {
        this.db.run('BEGIN IMMEDIATE');
        return;
      } catch (err) {
        if (!isBusy(err) || attempt >= BUSY_RETRIES) throw err;
        Bun.sleepSync(Math.min(200, 10 * 2 ** attempt) * (0.5 + Math.random()));
      }
    }
  }

  /** Run `fn` in one short write transaction; subscribers hear about it only after COMMIT. */
  protected tx<T>(fn: () => T): T {
    if (this.inTx) return fn();
    this.begin();
    this.inTx = true;
    let committed = false;
    try {
      const result = fn();
      this.db.run('COMMIT');
      committed = true;
      return result;
    } catch (err) {
      try {
        this.db.run('ROLLBACK');
      } catch { // silent-read-ok: SQLite already rolled the transaction back (e.g. on SQLITE_FULL); the original error is rethrown below.
      }
      throw err;
    } finally {
      this.inTx = false;
      const children = this.touchedChildren;
      const work = this.workAdded;
      this.touchedChildren = new Set();
      this.workAdded = false;
      if (committed) this.publish(children, work);
    }
  }

  private publish(children: Set<string>, work: boolean): void {
    const targets: Array<() => void> = [];
    for (const child of children) for (const listener of this.childListeners.get(child) ?? []) targets.push(listener);
    if (work) targets.push(...this.workListeners);
    for (const listener of targets) {
      try {
        listener();
      } catch {
        // A failing waiter must not break the writer or the other waiters.
      }
    }
  }

  subscribeChildEvents(child_id: string, listener: () => void): () => void {
    let listeners = this.childListeners.get(child_id);
    if (!listeners) {
      listeners = new Set();
      this.childListeners.set(child_id, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && this.childListeners.get(child_id) === listeners) this.childListeners.delete(child_id);
    };
  }

  /** In-process wake for the upstream side: fires after a commit that queued new work. */
  subscribeWork(listener: () => void): () => void {
    this.workListeners.add(listener);
    return () => {
      this.workListeners.delete(listener);
    };
  }

  private messageFor(child_id: string, message_id: string): MessageRow | null {
    return this.stmt(`SELECT ${MESSAGE_COLUMNS} FROM relay_messages WHERE child_id = ? AND message_id = ?`).get(child_id, message_id) as MessageRow | null;
  }

  private messageByOp(op_id: string): MessageRow | null {
    return this.stmt(`SELECT ${MESSAGE_COLUMNS} FROM relay_messages WHERE op_id = ?`).get(op_id) as MessageRow | null;
  }

  private appendEvent(row: MessageRow, status: RelayMessageStatus, nowIso: string, body: EventBody = {}): void {
    const next = this.stmt(
      'INSERT INTO relay_child_seq (child_id, last_seq) VALUES (?, 1) ON CONFLICT (child_id) DO UPDATE SET last_seq = last_seq + 1 RETURNING last_seq',
    ).get(row.child_id) as { last_seq: number };
    this.stmt(
      `INSERT INTO relay_events (child_id, ${EVENT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.child_id, next.last_seq, row.message_id, row.thread_id, row.lane, status, row.kind, row.intent,
      body.payload_json ?? null, body.text ?? null, body.result_ref ?? null, body.result_parts ?? null, nowIso,
    );
    this.touchedChildren.add(row.child_id);
  }

  /** Mark a message whose TTL has passed as expired; returns the row as it now stands. */
  private expireIfStale(row: MessageRow, nowMs: number): MessageRow {
    const nowIso = isoAt(nowMs);
    if (TERMINAL.has(row.status) || row.expires_at > nowIso || isUndeliveredAlert(row)) return row;
    return this.tx(() => {
      const { changes } = this.stmt(
        `UPDATE relay_messages SET status = 'expired', lease_epoch = lease_epoch + 1, updated_at = ? WHERE child_id = ? AND message_id = ? AND ${ACTIVE_SQL}`,
      ).run(nowIso, row.child_id, row.message_id);
      if (changes === 0) return this.messageFor(row.child_id, row.message_id) ?? row;
      this.appendEvent(row, 'expired', nowIso);
      return { ...row, status: 'expired' as const, lease_epoch: row.lease_epoch + 1 };
    });
  }

  /** Content-addressed per child, so repeated identical results (a catalog fetched many times) share rows. */
  private storeResultChunks(child_id: string, chunks: string[], nowIso: string): { result_ref: string; result_parts: number } {
    if (chunks.length > RELAY_MAX_RESULT_PARTS || chunks.some((chunk) => typeof chunk !== 'string')) throw new RangeError('relay result has too many or malformed parts');
    const result_ref = `res_${createHash('sha256').update(JSON.stringify(chunks)).digest('hex').slice(0, 32)}`;
    const insert = this.stmt('INSERT OR IGNORE INTO relay_results (child_id, result_ref, part, total_parts, content, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    chunks.forEach((chunk, index) => insert.run(child_id, result_ref, index + 1, chunks.length, chunk, nowIso));
    return { result_ref, result_parts: chunks.length };
  }

  private quotaRefused(input: CreateRelayMessageInput, status: RelayMessageStatus, nowMs: number): boolean {
    const child = input.principal.child_id;
    const count = (sql: string, ...params: Array<string | number>): number => (this.stmt(sql).get(...params) as { n: number }).n;
    if (count('SELECT COUNT(*) AS n FROM relay_messages WHERE child_id = ? AND created_at >= ?', child, isoAt(nowMs - DAY_MS)) >= RELAY_MAX_MESSAGES_PER_CHILD_PER_DAY) return true;
    const expired = hasExpired(input.principal, nowMs);
    if (expired && count(`SELECT COUNT(*) AS n FROM relay_messages WHERE child_id = ? AND token_id = ? AND intent IS '${CRISIS_ALERT_INTENT}' AND created_at >= ? AND created_at >= ?`, child, input.principal.token_id, isoAt(nowMs - 60 * 60 * 1000), input.principal.expires_at) >= RELAY_ALERTS_PER_EXPIRED_TOKEN_PER_HOUR) return true;
    // Cards waiting for a parent program that is down stay active, so they must never crowd out a safety alert, nor alerts another request.
    if (input.intent !== CRISIS_ALERT_INTENT && !TERMINAL.has(status) && count(`SELECT COUNT(*) AS n FROM relay_messages WHERE child_id = ? AND intent IS NOT '${CRISIS_ALERT_INTENT}' AND ${ACTIVE_SQL}`, child) >= RELAY_MAX_ACTIVE_MESSAGES_PER_CHILD) return true;
    if (input.intent !== CHANNEL_REQUEST_INTENT) return false;
    const channel = input.payload?.channel_id;
    if (typeof channel === 'string' && this.hasPendingChannelRequest(child, channel, nowMs)) return true;
    return this.countChannelRequestsSince(child, isoAt(nowMs - DAY_MS)) >= RELAY_CHANNEL_REQUESTS_PER_DAY;
  }

  private hashIdempotencyKey(child: string, key: string): string {
    return createHash('sha256').update('gbrain-relay-idem-v1\0').update(child).update('\0').update(key).digest('hex');
  }

  createMessage(request: CreateRelayMessageInput, nowMs: number = Date.now()): CreateRelayMessageOutcome {
    // An alert from an expired token always starts its own thread: it must not reach into the child's earlier ones.
    const input = hasExpired(request.principal, nowMs) ? { ...request, thread_id: undefined, reply_to: undefined } : request;
    return this.tx(() => {
      const child = input.principal.child_id;
      const nowIso = isoAt(nowMs);
      const idempotencyDigest = this.hashIdempotencyKey(child, input.idempotency_key);
      const prior = this.stmt(`SELECT ${MESSAGE_COLUMNS} FROM relay_messages WHERE child_id = ? AND idempotency_key = ?`).get(child, idempotencyDigest) as MessageRow | null;
      if (prior) {
        if (prior.request_hash !== input.request_hash) return { kind: 'idempotency_conflict' };
        const current = this.expireIfStale(prior, nowMs);
        return { kind: 'replayed', op_id: current.op_id, output: sendOutput(current) };
      }
      let thread_id = input.thread_id;
      let lane = input.lane;
      if (input.reply_to !== undefined) {
        const parent = this.messageFor(child, input.reply_to);
        if (!parent || (thread_id !== undefined && thread_id !== parent.thread_id)) return { kind: 'forbidden_reply_to' };
        thread_id = parent.thread_id;
        lane ??= parent.lane;
      }
      thread_id ??= `thr_${randomBytes(12).toString('hex')}`;
      lane ??= 'default';
      const preStatus = input.initial_status ?? (this.isImmediateIntent(input) ? 'answered' : 'queued');
      if (this.quotaRefused(input, preStatus, nowMs)) return { kind: 'quota_exceeded' };

      const op_id = randomBytes(16).toString('hex');
      const hook = this.onMessageCreatedInTx(input, nowMs);
      const status = hook?.status ?? preStatus;
      const effectiveResponse = hook?.response !== undefined ? hook.response : (input.initial_response ?? null);
      const chunks = input.initial_result_chunks?.length ? this.storeResultChunks(child, input.initial_result_chunks, nowIso) : null;
      const row: MessageRow = {
        child_id: child,
        message_id: `msg_${randomBytes(16).toString('hex')}`,
        op_id,
        queue_id: `bobochang:${op_id}`,
        thread_id,
        lane,
        device_id: input.principal.device_id,
        kind: input.kind,
        intent: input.intent,
        payload_json: input.payload ? JSON.stringify(input.payload) : null,
        text: input.text,
        request_hash: input.request_hash,
        status,
        response_json: effectiveResponse ? JSON.stringify(effectiveResponse) : null,
        result_ref: chunks?.result_ref ?? null,
        result_parts: chunks?.result_parts ?? null,
        lease_epoch: 0,
        lease_expires_at: null,
        channel_title: input.channel_title ?? null,
        created_at: nowIso,
        expires_at: isoAt(nowMs + input.ttl_seconds * 1000),
      };
      const subject = input.intent === CHANNEL_REQUEST_INTENT && typeof input.payload?.channel_id === 'string' ? input.payload.channel_id : null;
      this.stmt('INSERT OR IGNORE INTO relay_threads (child_id, thread_id, created_at) VALUES (?, ?, ?)').run(child, thread_id, nowIso);
      this.stmt(
        `INSERT INTO relay_messages (${MESSAGE_COLUMNS}, token_id, subject_id, idempotency_key, reply_to, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.child_id, row.message_id, row.op_id, row.queue_id, row.thread_id, row.lane, row.device_id, row.kind, row.intent, row.payload_json,
        row.text, row.request_hash, row.status, row.response_json, row.result_ref, row.result_parts, row.lease_epoch, row.lease_expires_at,
        row.channel_title, row.created_at, row.expires_at, input.principal.token_id, subject, idempotencyDigest, input.reply_to ?? null, nowIso,
      );
      if (TERMINAL.has(status)) {
        this.appendEvent(row, status, nowIso, { payload_json: row.response_json, result_ref: row.result_ref, result_parts: row.result_parts });
      } else {
        this.appendEvent(row, status, nowIso, { payload_json: row.payload_json, text: row.text });
        this.workAdded = true;
      }
      return { kind: 'created', op_id, output: sendOutput(row) };
    });
  }

  getMessageForChild(child_id: string, message_id: string, nowMs: number = Date.now()): RelayMessageRecord | null {
    const found = this.messageFor(child_id, message_id);
    if (!found) return null;
    const row = this.expireIfStale(found, nowMs);
    return {
      op_id: row.op_id,
      message_id: row.message_id,
      thread_id: row.thread_id,
      lane: row.lane,
      child_id: row.child_id,
      device_id: row.device_id,
      kind: row.kind,
      intent: row.intent,
      status: row.status,
      response: parseObject(row.response_json),
      result_ref: row.result_ref,
      result_parts: row.result_parts,
      lease_epoch: row.lease_epoch,
      created_at: row.created_at,
      expires_at: row.expires_at,
    };
  }

  private eventsPage(child_id: string, bound: number, ascending: boolean, limit: number, thread_id?: string, lane?: string): { rows: EventRow[]; has_more: boolean } {
    const params: Array<string | number> = [child_id, bound];
    let sql = `SELECT ${EVENT_COLUMNS} FROM relay_events WHERE child_id = ? AND seq ${ascending ? '>' : '<'} ?`;
    if (thread_id !== undefined) {
      sql += ' AND thread_id = ?';
      params.push(thread_id);
    }
    if (lane !== undefined) {
      sql += ' AND lane = ?';
      params.push(lane);
    }
    const capped = clamp(limit, 1, 50);
    const rows = this.stmt(`${sql} ORDER BY seq ${ascending ? 'ASC' : 'DESC'} LIMIT ?`).all(...params, capped + 1) as EventRow[];
    const PAGE_PAYLOAD_BYTE_BUDGET = 24_000;
    const selected: EventRow[] = [];
    let bytes = 0;
    for (let i = 0; i < Math.min(rows.length, capped); i++) {
      const row = rows[i]!;
      const rowBytes = (row.payload_json?.length ?? 0) + (row.text?.length ?? 0);
      if (selected.length > 0 && bytes + rowBytes > PAGE_PAYLOAD_BYTE_BUDGET) {
        return { rows: selected, has_more: true };
      }
      selected.push(row);
      bytes += rowBytes;
    }
    return { rows: selected, has_more: rows.length > selected.length };
  }

  pollEvents(opts: { child_id: string; cursor?: string; thread_id?: string; lane?: string; limit: number; nowMs?: number }): RelayPollOutput {
    this.expireStale(opts.nowMs ?? Date.now(), opts.child_id);
    const after = seqOf(opts.cursor, 0);
    const { rows, has_more } = this.eventsPage(opts.child_id, after, true, opts.limit, opts.thread_id, opts.lane);
    return { cursor: String(rows.length > 0 ? rows[rows.length - 1]!.seq : after), has_more, events: rows.map(toEvent) };
  }

  getHistory(opts: { child_id: string; thread_id: string; lane?: string; before?: string; limit: number; nowMs?: number }): RelayHistoryOutput | null {
    const thread = this.stmt('SELECT 1 AS found FROM relay_threads WHERE child_id = ? AND thread_id = ?').get(opts.child_id, opts.thread_id);
    if (!thread) return null;
    this.expireStale(opts.nowMs ?? Date.now(), opts.child_id);
    const { rows, has_more } = this.eventsPage(opts.child_id, seqOf(opts.before, Number.MAX_SAFE_INTEGER), false, opts.limit, opts.thread_id, opts.lane);
    return { thread_id: opts.thread_id, has_more, messages: rows.map(toEvent) };
  }

  getResultPart(opts: { child_id: string; result_ref: string; part: number }): RelayResultOutput | null {
    const row = this.stmt('SELECT part, total_parts, content FROM relay_results WHERE child_id = ? AND result_ref = ? AND part = ?').get(
      opts.child_id, opts.result_ref, opts.part,
    ) as { part: number; total_parts: number; content: string } | null;
    return row ? { result_ref: opts.result_ref, part: row.part, total_parts: row.total_parts, content: row.content } : null;
  }

  cancelMessage(opts: { child_id: string; message_id: string; reason?: string; nowMs?: number }): { found: false } | { found: true; output: RelayCancelOutput } {
    const nowMs = opts.nowMs ?? Date.now();
    return this.tx(() => {
      const found = this.messageFor(opts.child_id, opts.message_id);
      if (!found) return { found: false as const };
      const row = this.expireIfStale(found, nowMs);
      if (TERMINAL.has(row.status)) return { found: true as const, output: { message_id: row.message_id, status: row.status, cancelled: false } };
      const nowIso = isoAt(nowMs);
      this.stmt(
        `UPDATE relay_messages SET status = 'cancelled', lease_epoch = lease_epoch + 1, cancel_reason = ?, updated_at = ? WHERE child_id = ? AND message_id = ?`,
      ).run(opts.reason?.slice(0, 256) ?? null, nowIso, row.child_id, row.message_id);
      this.appendEvent(row, 'cancelled', nowIso);
      return { found: true as const, output: { message_id: row.message_id, status: 'cancelled' as const, cancelled: true } };
    });
  }

  /** Expire overdue messages (for one child, or all). Reads first, so an idle store takes no write lock. */
  private expireStale(nowMs: number, child_id?: string): number {
    const nowIso = isoAt(nowMs);
    const scope = child_id === undefined ? '' : ' AND child_id = ?';
    const params = child_id === undefined ? [nowIso] : [nowIso, child_id];
    const sql = `SELECT ${MESSAGE_COLUMNS} FROM relay_messages WHERE ${ACTIVE_SQL} AND NOT ${UNDELIVERED_ALERT_SQL} AND expires_at <= ?${scope} LIMIT 500`;
    if ((this.stmt(sql).all(...params) as MessageRow[]).length === 0) return 0;
    return this.tx(() => {
      const overdue = this.stmt(sql).all(...params) as MessageRow[];
      for (const row of overdue) this.expireIfStale(row, nowMs);
      return overdue.length;
    });
  }

  private prune(nowMs: number): void {
    const cutoff = isoAt(nowMs - RELAY_RETENTION_MS);
    this.tx(() => {
      this.stmt(`DELETE FROM relay_messages WHERE NOT (${ACTIVE_SQL}) AND updated_at < ?`).run(cutoff);
      this.stmt(
        'DELETE FROM relay_events WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM relay_messages m WHERE m.child_id = relay_events.child_id AND m.message_id = relay_events.message_id)',
      ).run(cutoff);
      this.stmt(
        'DELETE FROM relay_results WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM relay_messages m WHERE m.child_id = relay_results.child_id AND m.result_ref = relay_results.result_ref)',
      ).run(cutoff);
      this.stmt(
        'DELETE FROM relay_threads WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM relay_messages m WHERE m.child_id = relay_threads.child_id AND m.thread_id = relay_threads.thread_id)',
      ).run(cutoff);
    });
  }

  expireStaleMessages(nowMs: number = Date.now()): number {
    const expired = this.expireStale(nowMs);
    if (nowMs - this.lastPruneMs >= 60 * 60 * 1000) {
      this.lastPruneMs = nowMs;
      this.prune(nowMs);
    }
    return expired;
  }

  private endpointDeclaredIntents(endpoint_id: string): string[] | null {
    const row = this.stmt('SELECT capabilities_json FROM relay_endpoints WHERE endpoint_id = ?').get(endpoint_id) as { capabilities_json: string } | null;
    if (!row) return null;
    try {
      const caps = JSON.parse(row.capabilities_json) as Record<string, unknown>;
      if (!caps || !Array.isArray(caps.supported_intents)) return null;
      return caps.supported_intents.filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 128);
    } catch { // silent-read-ok: malformed endpoint capabilities falls back to unfiltered lease
      return null;
    }
  }

  pullUpstreamWork(opts: { endpoint_id: string; limit: number; lease_ms: number; nowMs?: number }): RelayUpstreamWorkItem[] {
    const nowMs = opts.nowMs ?? Date.now();
    const nowIso = isoAt(nowMs);
    const leaseUntil = isoAt(nowMs + clamp(opts.lease_ms, 1000, 600000));
    const capped = clamp(opts.limit, 1, 100);
    this.expireStale(nowMs);
    return this.tx(() => {
      const declared = this.endpointDeclaredIntents(opts.endpoint_id);
      let rows: MessageRow[];
      if (declared === null) {
        rows = this.stmt(
          `SELECT ${MESSAGE_COLUMNS} FROM relay_messages
           WHERE (status = 'queued' OR (status = 'dispatched' AND (lease_expires_at IS NULL OR lease_expires_at <= ?))) AND (expires_at > ? OR ${UNDELIVERED_ALERT_SQL})
           ORDER BY ${LEASE_ORDER_SQL} LIMIT ?`,
        ).all(nowIso, nowIso, capped) as MessageRow[];
      } else if (declared.length === 0) {
        rows = this.stmt(
          `SELECT ${MESSAGE_COLUMNS} FROM relay_messages
           WHERE (status = 'queued' OR (status = 'dispatched' AND (lease_expires_at IS NULL OR lease_expires_at <= ?))) AND (expires_at > ? OR ${UNDELIVERED_ALERT_SQL}) AND intent IS NULL
           ORDER BY ${LEASE_ORDER_SQL} LIMIT ?`,
        ).all(nowIso, nowIso, capped) as MessageRow[];
      } else {
        const placeholders = declared.map(() => '?').join(', ');
        rows = this.stmt(
          `SELECT ${MESSAGE_COLUMNS} FROM relay_messages
           WHERE (status = 'queued' OR (status = 'dispatched' AND (lease_expires_at IS NULL OR lease_expires_at <= ?))) AND (expires_at > ? OR ${UNDELIVERED_ALERT_SQL})
             AND (intent IS NULL OR intent IN (${placeholders}))
           ORDER BY ${LEASE_ORDER_SQL} LIMIT ?`,
        ).all(nowIso, nowIso, ...declared, capped) as MessageRow[];
      }
      return rows.map((row) => {
        this.stmt(
          `UPDATE relay_messages SET status = 'dispatched', lease_epoch = lease_epoch + 1, lease_owner = ?, lease_expires_at = ?, updated_at = ? WHERE child_id = ? AND message_id = ?`,
        ).run(opts.endpoint_id, leaseUntil, nowIso, row.child_id, row.message_id);
        if (row.status === 'queued') this.appendEvent(row, 'dispatched', nowIso);
        return workItem({ ...row, status: 'dispatched', lease_epoch: row.lease_epoch + 1, lease_expires_at: leaseUntil, expires_at: this.answerBy(row, nowMs) });
      });
    });
  }

  /** The row an upstream call may still act on, or the reason it may not. Epoch fencing: a re-lease, cancel or expiry bumps it. */
  protected leasedRow(op_id: string, lease_epoch: number, nowMs: number): MessageRow | 'not_found' | 'stale_epoch' | 'terminal_status' {
    const found = this.messageByOp(op_id);
    if (!found) return 'not_found';
    const row = this.expireIfStale(found, nowMs);
    if (TERMINAL.has(row.status)) return 'terminal_status';
    return row.lease_epoch === lease_epoch ? row : 'stale_epoch';
  }

  /**
   * Atomic CAS check on relay_reconciler_state inside the settlement transaction so a
   * concurrent parent Undo (which advances generation without bumping lease_epoch) always
   * fences out a stale finalizer BEFORE message or star-ledger mutations commit.
   * - undefined: caller is not a reconciler finalizer -> allow.
   * - -1: finalizer observed no prior reconciler row -> require still absent.
   * - >=0: require row present, non-undone/non-terminal, and matching exact generation.
   */
  /** Hook invoked inside createMessage's BEGIN IMMEDIATE transaction after idempotency/quota checks pass. */
  /** Pre-classify whether an intent settles immediately before active-queue quota checks. */
  protected isImmediateIntent(_input: CreateRelayMessageInput): boolean {
    return false;
  }

  protected onMessageCreatedInTx(
    _input: CreateRelayMessageInput,
    _nowMs: number,
  ): { status?: RelayMessageStatus; response?: Record<string, unknown> | null } | null {
    return null;
  }

  protected writeVideoPermissionAuditInTx(
    _record: RelayVideoPermissionAuditInput,
    _op_id: string,
    _child_id: string,
    _nowMs: number,
  ): void {
    // Subclass overrides to persist relay_video_permission_audit atomically in the respond transaction.
  }

  /** Append a follow-up answered event on an existing message's thread (e.g. parent override of an AI video decision). */
  protected appendFollowupAnsweredEventInTx(
    op_id: string,
    response: Record<string, unknown>,
    nowIso: string,
  ): boolean {
    const row = this.messageByOp(op_id);
    if (!row) return false;
    const responseJson = JSON.stringify(response);
    this.stmt('UPDATE relay_messages SET response_json = ?, updated_at = ? WHERE child_id = ? AND message_id = ?').run(
      responseJson,
      nowIso,
      row.child_id,
      row.message_id,
    );
    this.appendEvent(row, 'answered', nowIso, { payload_json: responseJson });
    return true;
  }

  /** Write the finalized reconciler row inside the SAME BEGIN IMMEDIATE transaction as the terminal message commit. */
  protected writeFinalizedReconcilerInTx(
    record: RelayReconcilerRecord,
    op_id: string,
    message_id: string,
    child_id: string,
  ): void {
    if (
      record.op_id !== op_id ||
      record.queue_id !== `bobochang:${op_id}` ||
      record.message_id !== message_id ||
      record.child_id !== child_id
    ) {
      throw new Error('finalized_reconciler_record identity mismatch');
    }
    if (record.parent_note !== undefined && record.parent_note !== null && !relaySanitize(record.parent_note, 'outbound').ok) {
      throw new RelayStoreSecurityError('Refusing secret- or path-bearing parent_note in finalized reconciler state');
    }
    if (record.reply_message !== undefined && record.reply_message !== null && !relaySanitize(record.reply_message, 'outbound').ok) {
      throw new RelayStoreSecurityError('Refusing secret- or path-bearing reply_message in finalized reconciler state');
    }
    const finalized: RelayReconcilerRecord = { ...record, state: 'finalized' };
    this.stmt(
      `INSERT INTO relay_reconciler_state (queue_id, state, record_json, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (queue_id) DO UPDATE SET state = excluded.state, record_json = excluded.record_json, updated_at = excluded.updated_at`,
    ).run(finalized.queue_id, finalized.state, JSON.stringify(finalized), finalized.updated_at);
  }

  protected assertReconcilerGeneration(
    op_id: string,
    expectedGeneration: number | undefined,
    finalizedRecord?: RelayReconcilerRecord,
  ): boolean {
    if (finalizedRecord !== undefined) {
      if (expectedGeneration === undefined || !Number.isInteger(expectedGeneration) || expectedGeneration < -1) {
        return false;
      }
      if (finalizedRecord.state !== 'finalized') return false;
      if (expectedGeneration === -1) {
        if (!Number.isInteger(finalizedRecord.generation) || finalizedRecord.generation < 1) return false;
      } else if (
        finalizedRecord.generation !== expectedGeneration &&
        finalizedRecord.generation !== expectedGeneration + 1
      ) {
        return false;
      }
    }
    if (expectedGeneration === undefined) return true;
    const row = this.stmt('SELECT state, record_json FROM relay_reconciler_state WHERE queue_id = ?').get(
      `bobochang:${op_id}`,
    ) as { state: string; record_json: string } | null;
    if (expectedGeneration === -1) return row === null;
    if (!row) return false;
    if (row.state === 'undone' || row.state === 'finalized' || row.state === 'expired_mismatch') return false;
    try {
      const parsed = JSON.parse(row.record_json) as { generation?: number };
      return parsed.generation === expectedGeneration;
    } catch { // silent-read-ok: malformed reconciler row fails closed
      return false;
    }
  }

  /** Until when the parent can answer, as the card says it. Only a safety alert gets more time than its device gave it. */
  private answerBy(row: MessageRow, nowMs: number): string {
    const answerUntil = isoAt(nowMs + ALERT_ANSWER_MS);
    return isUndeliveredAlert(row) && row.expires_at < answerUntil ? answerUntil : row.expires_at;
  }

  private keepUntil(row: MessageRow, status: RelayMessageStatus, nowMs: number): string {
    return status === 'awaiting_parent' && isUndeliveredAlert(row) ? isoAt(Date.parse(this.answerBy(row, nowMs)) + ALERT_SETTLE_MS) : row.expires_at;
  }

  markUpstreamProgress(opts: { op_id: string; lease_epoch: number; status: 'dispatched' | 'awaiting_parent'; lease_extend_ms?: number; nowMs?: number }): boolean {
    const nowMs = opts.nowMs ?? Date.now();
    return this.tx(() => {
      const row = this.leasedRow(opts.op_id, opts.lease_epoch, nowMs);
      if (typeof row === 'string') return false;
      const nowIso = isoAt(nowMs);
      this.stmt('UPDATE relay_messages SET status = ?, lease_expires_at = ?, expires_at = ?, updated_at = ? WHERE child_id = ? AND message_id = ?').run(
        opts.status, isoAt(nowMs + clamp(opts.lease_extend_ms ?? 30000, 1000, 600000)), this.keepUntil(row, opts.status, nowMs), nowIso, row.child_id, row.message_id,
      );
      if (row.status !== opts.status) this.appendEvent(row, opts.status, nowIso);
      return true;
    });
  }

  respondUpstreamWork(input: RelayUpstreamRespondInput, nowMs: number = Date.now()): { applied: boolean; reason?: 'not_found' | 'stale_epoch' | 'terminal_status' } {
    return this.tx(() => {
      if (!this.assertReconcilerGeneration(input.op_id, input.expected_reconciler_generation, input.finalized_reconciler_record)) {
        return { applied: false, reason: 'stale_epoch' as const };
      }
      const row = this.leasedRow(input.op_id, input.lease_epoch, nowMs);
      if (typeof row === 'string') return { applied: false, reason: row };
      if (row.message_id !== input.message_id) return { applied: false, reason: 'not_found' as const };
      const nowIso = isoAt(nowMs);
      const response_json = input.response ? JSON.stringify(input.response) : null;
      if (input.status === 'awaiting_parent' && row.status === 'awaiting_parent' && row.response_json === response_json) return { applied: true };
      const chunks = input.status === 'answered' && input.result_chunks?.length ? this.storeResultChunks(row.child_id, input.result_chunks, nowIso) : null;
      const error_code = input.status === 'failed' ? (/^[a-z0-9_.:-]{1,64}$/.test(input.error_code ?? '') ? input.error_code! : 'upstream_error') : null;
      this.stmt(
        'UPDATE relay_messages SET status = ?, response_json = ?, result_ref = ?, result_parts = ?, error_code = ?, expires_at = ?, updated_at = ? WHERE child_id = ? AND message_id = ?',
      ).run(input.status, response_json, chunks?.result_ref ?? null, chunks?.result_parts ?? null, error_code, this.keepUntil(row, input.status, nowMs), nowIso, row.child_id, row.message_id);
      this.appendEvent(row, input.status, nowIso, { payload_json: response_json, result_ref: chunks?.result_ref, result_parts: chunks?.result_parts });
      if (input.finalized_reconciler_record && TERMINAL.has(input.status)) {
        this.writeFinalizedReconcilerInTx(input.finalized_reconciler_record, row.op_id, row.message_id, row.child_id);
      }
      if (input.video_permission_audit && input.status === 'answered') {
        this.writeVideoPermissionAuditInTx(input.video_permission_audit, row.op_id, row.child_id, nowMs);
      }
      return { applied: true };
    });
  }

  getWorkByOpId(op_id: string): RelayUpstreamWorkItem | null {
    const row = this.messageByOp(op_id);
    return row ? workItem(row) : null;
  }

  listAwaitingParentWork(limit: number = 100, after?: RelayAwaitingParentCursor): RelayUpstreamWorkItem[] {
    const capped = clamp(limit, 1, 500);
    const rows = after
      ? (this.stmt(
          `SELECT ${MESSAGE_COLUMNS} FROM relay_messages
           WHERE status = 'awaiting_parent' AND (created_at > ? OR (created_at = ? AND op_id > ?))
           ORDER BY created_at ASC, op_id ASC LIMIT ?`,
        ).all(after.created_at, after.created_at, after.op_id, capped) as MessageRow[])
      : (this.stmt(
          `SELECT ${MESSAGE_COLUMNS} FROM relay_messages
           WHERE status = 'awaiting_parent'
           ORDER BY created_at ASC, op_id ASC LIMIT ?`,
        ).all(capped) as MessageRow[]);
    return rows.map(workItem);
  }

  countChannelRequestsSince(child_id: string, sinceIso: string): number {
    const row = this.stmt('SELECT COUNT(*) AS n FROM relay_messages WHERE child_id = ? AND intent = ? AND created_at >= ?').get(child_id, CHANNEL_REQUEST_INTENT, sinceIso) as { n: number };
    return row.n;
  }

  hasPendingChannelRequest(child_id: string, channel_id: string, nowMs: number = Date.now()): boolean {
    const row = this.stmt(
      `SELECT 1 AS found FROM relay_messages WHERE child_id = ? AND intent = ? AND subject_id = ? AND ${ACTIVE_SQL} AND expires_at > ? LIMIT 1`,
    ).get(child_id, CHANNEL_REQUEST_INTENT, channel_id, isoAt(nowMs));
    return row !== null && row !== undefined;
  }
}
