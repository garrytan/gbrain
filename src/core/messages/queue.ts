/**
 * The messages a chat app handed over, on disk from the moment they arrive until 30 days after they are on a page.
 *
 * WhatsApp and Signal deliver each message once, so a collector puts it here BEFORE it lets the app know it arrived
 * (`receive` returns only after the write is on disk, `synchronous=FULL`), and nothing leaves the queue before its page
 * write committed. One SQLite file per linked account under `~/.gbrain/messages/<connection>/`, mode 0600. It has no size
 * limit: a full disk is an error the collector reports and stops on, never a reason to drop a message.
 *
 * Saving works in batches (save.ts): a batch's text, page and request ID are fixed here before the first attempt, so a
 * retry after a crash sends the same request again and the text is added once. A batch keeps its row for good, without
 * its text after 30 days: with it, the brain can be asked what it still has after an older copy of it was put back.
 */
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gbrainPath } from '../config.ts';
import { appOf, isConnection, type ChatMessage, type Connection, type MessageApp } from './types.ts';

/** The collector item of a day's page, or of a further part of it. */
export const itemOf = ({ day, part }: Pick<Batch, 'day' | 'part'>): string => (part === 1 ? day : `${day}/${part}`);

export const KEEP_SAVED_DAYS = 30;
/** How the error of an arrival starts that is a part of the history and not one message. */
export const HISTORY_UNREAD = 'Part of the chats from before the link could not be fetched';
const DAY_MS = 86_400_000;
/** How far the clocks of a phone and this machine may be apart. */
const CLOCKS_MS = 10 * 60_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, chat TEXT NOT NULL, sent_at TEXT NOT NULL,
  body TEXT NOT NULL, received_at INTEGER NOT NULL, batch TEXT, saved_at INTEGER, held INTEGER NOT NULL DEFAULT 0);
DROP INDEX IF EXISTS messages_waiting;
DROP INDEX IF EXISTS messages_by_chat;
CREATE INDEX IF NOT EXISTS messages_to_save ON messages(chat,sent_at,id,received_at) WHERE batch IS NULL AND held=0;
CREATE INDEX IF NOT EXISTS messages_held ON messages(chat) WHERE held=1;
CREATE INDEX IF NOT EXISTS messages_batch ON messages(batch) WHERE batch IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_kept ON messages(saved_at) WHERE saved_at IS NOT NULL AND body<>'';
CREATE TABLE IF NOT EXISTS arrivals (
  id INTEGER PRIMARY KEY AUTOINCREMENT, raw TEXT NOT NULL, plain BLOB, received_at INTEGER NOT NULL, error TEXT);
CREATE INDEX IF NOT EXISTS messages_of_chat ON messages(chat) WHERE batch IS NULL;
DROP INDEX IF EXISTS messages_unsaved;
CREATE INDEX IF NOT EXISTS messages_open ON messages(held,received_at,batch) WHERE saved_at IS NULL;
CREATE INDEX IF NOT EXISTS messages_sent ON messages(sent_at);
CREATE TABLE IF NOT EXISTS batches (
  ord INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, day TEXT NOT NULL, part INTEGER NOT NULL, head TEXT NOT NULL, text TEXT NOT NULL,
  known TEXT NOT NULL DEFAULT '', first_sent TEXT NOT NULL, last_sent TEXT NOT NULL, created_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  next_try_at INTEGER NOT NULL DEFAULT 0, error_code TEXT, error_message TEXT, failing_since INTEGER, saved_at INTEGER, seq INTEGER);
CREATE INDEX IF NOT EXISTS batches_open ON batches(ord) WHERE saved_at IS NULL;
CREATE INDEX IF NOT EXISTS batches_saved ON batches(seq) WHERE seq IS NOT NULL;
CREATE INDEX IF NOT EXISTS batches_kept ON batches(saved_at) WHERE saved_at IS NOT NULL AND head<>'';
CREATE INDEX IF NOT EXISTS batches_day ON batches(day);
CREATE TABLE IF NOT EXISTS people (chat TEXT NOT NULL, sender TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (chat, sender));
CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, page_key TEXT NOT NULL, name TEXT, is_group INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS joined (chat TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY, part INTEGER NOT NULL, bytes INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS removed (item TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS aliases (alias TEXT PRIMARY KEY, chat TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS aliases_of ON aliases(chat);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, started_at INTEGER NOT NULL, finished_at INTEGER, ok INTEGER, code TEXT, message TEXT, received INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

export interface QueuedMessage { id: number; message: ChatMessage }

export interface Batch {
  /** The request ID of its text. */
  id: string;
  /** `<chat key>/<day>`; a day that is full, or whose page the owner deleted, goes on in its next part. */
  day: string;
  part: number;
  /** The page's frontmatter and heading, used when there is no page yet. */
  head: string;
  text: string;
  attempts: number;
  /** When its oldest and its newest message were sent. */
  firstSent: string;
  lastSent: string;
}

export type NewBatch = Pick<Batch, 'day' | 'part' | 'head' | 'text'> & {
  /** What is on the page already, sent there by another copy of this queue. */
  known: string;
  ids: readonly number[];
  sent: { first: string; last: string };
};

/** At most so many messages go into the file in one write, so that the server is never kept waiting for long. */
const WRITE_AT_ONCE = 200;
/** How long the server lets its one thread wait for the collector's write before it tries again later (`whenFree`). */
export const SERVER_WAITS_MS = 250;

/** Runs a write on a queue the collector may be writing to at this moment, without holding up everything else meanwhile. */
export async function whenFree<T>(write: () => T, tries = 60): Promise<T> {
  for (;;) {
    try { return write(); } catch (error) {
      if (!String((error as { code?: string }).code).startsWith('SQLITE_BUSY') || --tries <= 0) throw error;
      await Bun.sleep(200);
    }
  }
}

export function messagesDir(connection: Connection, root: string = gbrainPath('messages')): string {
  return join(root, connection.replace(':', '-'));
}

/** The connections of an app that have a queue on this machine. */
export function connectionsHere(app: MessageApp, root: string = gbrainPath('messages')): Connection[] {
  if (!existsSync(root)) return [];
  return readdirSync(root).filter(name => existsSync(join(root, name, 'queue.sqlite'))).map(name => name.replace('-', ':'))
    .filter(isConnection).filter(connection => appOf(connection) === app).sort();
}

/**
 * Holds `<folder>/<name>.lock` until `close()` or the end of the process, however it ends; null when another process
 * holds it.
 */
export function holdLock(folder: string, name: string, waitMs = 0): Database | null {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, `${name}.lock`);
  const lock = new Database(path, { create: true });
  chmodSync(path, 0o600);
  try {
    lock.exec(`PRAGMA busy_timeout=${waitMs}; BEGIN EXCLUSIVE;`);
    return lock;
  } catch (error) {
    lock.close();
    if ((error as { code?: string }).code === 'SQLITE_BUSY') return null;
    throw error;
  }
}

export function openQueue(connection: Connection, root?: string, waitMs?: number): MessageQueue {
  return new MessageQueue(connection, join(messagesDir(connection, root), 'queue.sqlite'), waitMs);
}

/** SQLite gives its two side files the mode the main one has when it is opened, and a file put back from a copy may have any. */
function onlyForOwner(path: string): void {
  const folder = dirname(path);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  // A folder another user owns can't be changed, and the files in it are closed without it.
  try { chmodSync(folder, 0o700); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error; }
  closeSync(openSync(path, 'a', 0o600));
  for (const file of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(file)) chmodSync(file, 0o600);
}

export class MessageQueue {
  readonly db: Database;
  readonly app: MessageApp;

  constructor(readonly connection: Connection, readonly path: string, waitMs = 10_000) {
    this.app = appOf(connection);
    if (path !== ':memory:') onlyForOwner(path);
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec('PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    // A file from before the first release: what it had not saved yet waits again, and the rest stays as it is.
    if (this.db.query("SELECT 1 FROM pragma_table_info('batches') WHERE name='mode'").get()) {
      this.tx(() => this.db.exec('UPDATE messages SET batch=NULL WHERE saved_at IS NULL; DROP TABLE batches; DROP TABLE IF EXISTS pages; DROP TABLE IF EXISTS outbox;'));
    }
    this.db.exec(SCHEMA);
    if (!this.get('queue')) this.db.query("INSERT OR IGNORE INTO state(k,v) VALUES('queue',?)").run(randomUUID());
    this.db.exec(`PRAGMA busy_timeout=${waitMs}`);
  }

  /** Tells this file from another one of the same account, and from itself after an older copy of it was put back. */
  get queueId(): string { return this.get('queue')!; }

  /** Another name, once it is known that this file is an older copy of itself. */
  renew(): void { this.set('queue', randomUUID()); }

  close(): void { this.db.close(); }

  tx<T>(work: () => T): T { return this.db.transaction(work).immediate(); }

  get(key: string): string | null {
    return this.db.query<{ v: string }, [string]>('SELECT v FROM state WHERE k=?').get(key)?.v ?? null;
  }

  set(key: string, value: string | null): void {
    if (value === null) this.db.query('DELETE FROM state WHERE k=?').run(key);
    else this.db.query('INSERT INTO state(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(key, value);
  }

  /**
   * Records that two IDs are one chat (WhatsApp's `@lid` and the phone number). A chat that already has pages keeps
   * their address; when both have, new messages go to the phone number's.
   */
  link(alias: string, chat: string): void {
    if (alias === chat) return;
    this.tx(() => {
      const target = this.resolve(chat);
      this.db.query('INSERT INTO aliases(alias,chat) VALUES(?,?) ON CONFLICT(alias) DO UPDATE SET chat=excluded.chat').run(alias, target);
      this.db.query('UPDATE aliases SET chat=? WHERE chat=?').run(target, alias);
      const known = this.db.query<{ page_key: string; name: string | null; is_group: number }, [string]>('SELECT page_key,name,is_group FROM chats WHERE id=?');
      const old = known.get(alias);
      if (old && !known.get(target)) this.db.query('INSERT INTO chats(id,page_key,name,is_group) VALUES(?,?,?,?)').run(target, old.page_key, old.name, old.is_group);
      if (this.db.query('SELECT 1 FROM joined WHERE chat IN (?,?)').get(alias, target)) { this.join(alias); this.join(target); }
      this.db.query('INSERT OR IGNORE INTO people(chat,sender,name) SELECT ?,sender,name FROM people WHERE chat=?').run(target, alias);
      // One person, so one sender: otherwise the two count as two people of one name.
      this.db.query('UPDATE OR REPLACE people SET sender=? WHERE sender=?').run(target, alias);
      this.db.query('UPDATE messages SET chat=? WHERE chat=? AND batch IS NULL').run(target, alias);
    });
  }

  /** The chat an ID stands for: itself unless it is a known alias. */
  resolve(id: string): string {
    return this.db.query<{ chat: string }, [string]>('SELECT chat FROM aliases WHERE alias=?').get(id)?.chat ?? id;
  }

  /** The other IDs of a chat or a person. */
  aliasesOf(id: string): string[] { return this.db.query<{ alias: string }, [string]>('SELECT alias FROM aliases WHERE chat=?').all(id).map(row => row.alias); }

  /**
   * Puts messages on disk; returns how many were new. A message delivered twice counts once. Messages of a group in
   * which the owner has written nothing yet are held (a reaction, a vote or a deletion isn't writing): they stay here, without an end, and all go to their pages once he
   * writes there or `releaseHeld` is called.
   */
  receive(messages: readonly ChatMessage[], now: number = Date.now()): number {
    if (!messages.length) return 0;
    const insert = this.db.query('INSERT INTO messages(key,chat,sent_at,body,received_at,held) VALUES(?1,?2,?3,?4,?5,?6 AND NOT EXISTS (SELECT 1 FROM joined WHERE chat=?2)) ON CONFLICT(key) DO NOTHING');
    const person = this.db.query('INSERT INTO people(chat,sender,name) VALUES(?,?,?) ON CONFLICT(chat,sender) DO UPDATE SET name=excluded.name');
    let added = 0;
    for (let at = 0; at < messages.length; at += WRITE_AT_ONCE) this.tx(() => {
      for (const message of messages.slice(at, at + WRITE_AT_ONCE)) {
        if (![message.sentAt, message.change?.sentAt ?? message.sentAt].every(at => Number.isFinite(Date.parse(at)))) throw new Error(`message without a valid time from ${this.app}`);
        if (message.otherKeys?.some(key => this.sentAt(key) !== null)) continue;
        const chat = this.resolve(message.chat);
        if (message.group && message.direction === 'out' && !message.sign && message.change?.kind !== 'deleted') this.join(chat);
        const fresh = insert.run(message.key, chat, new Date(message.sentAt).toISOString(), JSON.stringify({ ...message, otherKeys: undefined }), now, message.group ? 1 : 0).changes > 0;
        if (!fresh) continue;
        added++;
        if (message.direction === 'in' && message.sender && message.senderName) person.run(chat, message.sender, message.senderName);
      }
    });
    return added;
  }

  private join(chat: string): void {
    if (this.db.query('INSERT OR IGNORE INTO joined(chat) VALUES(?)').run(chat).changes) this.db.query('UPDATE messages SET held=0 WHERE chat=? AND held=1').run(chat);
  }

  /** Every held message goes to its page too, for an owner who wants all his groups. */
  releaseHeld(): void { this.db.query('UPDATE messages SET held=0 WHERE held=1').run(); }

  /** Groups the owner has written nothing in, with messages that are held for them. */
  heldGroups(): number { return this.db.query<{ n: number }, []>('SELECT count(DISTINCT chat) AS n FROM messages WHERE held=1').get()!.n; }

  heldCount(): number { return this.db.query<{ n: number }, []>('SELECT count(*) AS n FROM messages WHERE held=1').get()!.n; }

  /**
   * What arrived before this time stays here and goes to no page: an ISO time, `later` for everything, or null for nothing.
   * It is the time of arrival that counts: another program that stopped then has no message that came afterwards, however
   * long ago that one was sent.
   */
  get pagesFrom(): string | null { return this.get('pages_from'); }
  private get pagesFromMs(): number { const from = this.pagesFrom; return from === null ? 0 : from === 'later' ? Number.MAX_SAFE_INTEGER : Date.parse(from); }
  keepBack(from: string | null): void { if (from !== this.pagesFrom) this.set('pages_from', from); }
  keptBack(): number {
    return this.db.query<{ n: number }, [number]>('SELECT count(*) AS n FROM messages WHERE saved_at IS NULL AND held=0 AND received_at<? AND batch IS NULL').get(this.pagesFromMs)!.n;
  }

  /** Chat by chat, each in the order it was written: a phone hands its history over in parts, the newest first. */
  waiting(limit: number, after?: QueuedMessage): QueuedMessage[] {
    const from = after ? [after.message.chat, new Date(after.message.sentAt).toISOString(), after.id] as const : ['', '', 0] as const;
    return this.db.query<{ id: number; chat: string; body: string }, [string, string, number, number, number]>('SELECT id,chat,body FROM messages WHERE batch IS NULL AND held=0 AND (chat,sent_at,id)>(?,?,?) AND received_at>=? ORDER BY chat,sent_at,id LIMIT ?')
      .all(...from, this.pagesFromMs, limit).map(row => ({ id: row.id, message: { ...JSON.parse(row.body) as ChatMessage, chat: row.chat } }));
  }

  /** Messages on their way to a page; held ones and those kept back aren't. */
  unsavedCount(): number {
    return this.db.query<{ n: number }, [number]>('SELECT (SELECT count(*) FROM messages WHERE saved_at IS NULL AND held=0 AND (received_at>=? OR batch IS NOT NULL)) + (SELECT count(*) FROM arrivals) AS n').get(this.pagesFromMs)!.n;
  }

  /** Puts what the app sent on disk as it is, before the app hears that it arrived; `readArrivals` turns it into messages. */
  arrive(raw: string, plain: Uint8Array | null, now: number = Date.now()): void {
    this.db.query('INSERT INTO arrivals(raw,plain,received_at) VALUES(?,?,?)').run(raw, plain, now);
  }

  /**
   * Turns arrivals into messages, oldest first; each is gone from here once all its messages are in.
   * One that can't be read stays with its reason. `retry` tries those again too, without the parts of the history that
   * could not be fetched; `history` tries only these parts. What `ending` cuts off stays as it is.
   */
  async readArrivals(read: (arrival: { raw: string; plain: Uint8Array | null; receivedAt: number }) => Promise<ChatMessage[]> | ChatMessage[],
    opts: { retry?: boolean; history?: boolean; ending?: AbortSignal } = {}): Promise<{ added: number; unread: number }> {
    let added = 0;
    let unread = 0;
    const history = `substr(coalesce(error,''),1,${HISTORY_UNREAD.length})='${HISTORY_UNREAD}'`;
    const which = opts.history ? history : opts.retry ? `NOT ${history}` : 'error IS NULL';
    for (let after = 0;;) {
      const row = this.db.query<{ id: number; raw: string; plain: Uint8Array | null; received_at: number }, [number]>(
        `SELECT id,raw,plain,received_at FROM arrivals WHERE id>? AND ${which} ORDER BY id LIMIT 1`).get(after);
      if (!row) return { added, unread };
      after = row.id;
      try {
        const messages = await read({ raw: row.raw, plain: row.plain, receivedAt: row.received_at });
        // Cut off in between, it is read again, and what is here already is not added twice. What counts for `pages_from` is
        // when it came, not when it could be read.
        added += this.receive(messages, row.received_at);
        this.db.query('DELETE FROM arrivals WHERE id=?').run(row.id);
      } catch (error) {
        unread++;
        if (opts.ending?.aborted) continue;
        this.db.query('UPDATE arrivals SET error=? WHERE id=?').run(error instanceof Error ? error.message : String(error), row.id);
      }
    }
  }

  /** What the app sent that is no message yet. */
  arrivalCount(): number { return this.db.query<{ n: number }, []>('SELECT count(*) AS n FROM arrivals').get()!.n; }

  sentAt(key: string): string | null {
    return this.db.query<{ sent_at: string }, [string]>('SELECT sent_at FROM messages WHERE key=?').get(key)?.sent_at ?? null;
  }

  newestSentAt(): string | null { return this.db.query<{ at: string | null }, []>('SELECT max(sent_at) AS at FROM messages').get()!.at; }

  /** The page key of a chat, fixed at its first message; its newest name. */
  chat(id: string, first: { key: string; name: string | null; group: boolean }): { key: string; name: string | null; group: boolean } {
    this.db.query(`INSERT INTO chats(id,page_key,name,is_group) VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=coalesce(excluded.name,chats.name), is_group=excluded.is_group`).run(id, first.key, first.name, first.group ? 1 : 0);
    const row = this.db.query<{ page_key: string; name: string | null; is_group: number }, [string]>('SELECT page_key,name,is_group FROM chats WHERE id=?').get(id)!;
    return { key: row.page_key, name: row.name, group: row.is_group === 1 };
  }

  peopleOf(chat: string): Array<{ sender: string; name: string }> {
    return this.db.query<{ sender: string; name: string }, [string]>('SELECT sender,name FROM people WHERE chat=?').all(chat);
  }

  /** Days with a batch that isn't saved yet: their later messages wait behind it. */
  openDays(): Set<string> {
    return new Set(this.db.query<{ day: string }, []>('SELECT DISTINCT day FROM batches WHERE saved_at IS NULL').all().map(r => r.day));
  }

  /** The part of a day that new messages go to, with its size. */
  dayPart(day: string): { part: number; bytes: number } {
    return this.db.query<{ part: number; bytes: number }, [string]>('SELECT part,bytes FROM days WHERE day=?').get(day) ?? { part: 1, bytes: 0 };
  }

  setDayPart(day: string, { part, bytes }: { part: number; bytes: number }): void {
    this.db.query('INSERT INTO days(day,part,bytes) VALUES(?,?,?) ON CONFLICT(day) DO UPDATE SET part=excluded.part, bytes=excluded.bytes').run(day, part, bytes);
  }

  addBatch({ day, part, head, text, known, ids, sent }: NewBatch, now: number): void {
    const id = randomUUID();
    this.db.query('INSERT INTO batches(id,day,part,head,text,known,first_sent,last_sent,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(id, day, part, head, text, known, sent.first, sent.last, now);
    const at = this.dayPart(day);
    if (part >= at.part) this.setDayPart(day, { part, bytes: (at.part === part ? at.bytes : 0) + Buffer.byteLength(text, 'utf8') });
    const mark = this.db.query('UPDATE messages SET batch=? WHERE id=? AND batch IS NULL');
    for (const message of ids) if (mark.run(id, message).changes !== 1) throw new Error('a waiting message was taken by another save');
  }

  /** Batches whose turn it is, oldest first. A batch waits while an earlier one of its day waits, so a day keeps its order. */
  dueBatches(now: number): Batch[] {
    return this.db.query<Batch, [number]>(
      `SELECT id,day,part,head,text,attempts,first_sent AS firstSent,last_sent AS lastSent FROM batches b WHERE saved_at IS NULL AND next_try_at<=?1
         AND NOT EXISTS (SELECT 1 FROM batches e WHERE e.saved_at IS NULL AND e.day=b.day AND e.ord<b.ord AND e.next_try_at>?1) ORDER BY ord`).all(now);
  }

  /** The attempt goes on disk before the page write, so a crash in between counts as an attempt. */
  startAttempt(id: string): void { this.db.query('UPDATE batches SET attempts=attempts+1 WHERE id=?').run(id); }

  /** The number of batches saved so far; the brain keeps it too, so that an older copy of either is noticed. */
  get seq(): number { return Number(this.get('seq') ?? 0); }

  batchSaved(id: string, now: number): void {
    this.tx(() => {
      const seq = this.seq + 1;
      this.set('seq', String(seq));
      this.db.query('UPDATE batches SET saved_at=?, seq=?, error_code=NULL, error_message=NULL, failing_since=NULL WHERE id=?').run(now, seq, id);
      this.db.query('UPDATE messages SET saved_at=? WHERE batch=?').run(now, id);
    });
  }

  batchFailed(id: string, error: { code: string; message: string }, nextTryAt: number, now: number): void {
    this.db.query('UPDATE batches SET error_code=?, error_message=?, next_try_at=?, failing_since=coalesce(failing_since,?) WHERE id=?')
      .run(error.code, error.message, nextTryAt, now, id);
  }

  /** The same text under a new request ID, for one the brain turned down. */
  resubmit(id: string): void {
    this.tx(() => {
      const next = randomUUID();
      this.db.query('UPDATE batches SET id=? WHERE id=?').run(next, id);
      this.db.query('UPDATE messages SET batch=? WHERE batch=?').run(next, id);
    });
  }

  /** The batch goes to the next part of its day, as do the messages after it. */
  nextPart({ id, day, part, text }: Batch): void {
    this.tx(() => {
      this.db.query('UPDATE batches SET part=? WHERE id=?').run(part + 1, id);
      if (this.dayPart(day).part <= part) this.setDayPart(day, { part: part + 1, bytes: Buffer.byteLength(text, 'utf8') });
    });
  }

  /** Batches saved after `seq`, oldest first. `kept`: their messages are still here. */
  savedAfter(seq: number, limit: number): Array<{ id: string; seq: number; day: string; part: number; kept: boolean; first: number; last: number }> {
    return this.db.query<{ id: string; seq: number; day: string; part: number; head: string; first_sent: string; last_sent: string }, [number, number]>(
      'SELECT id,seq,day,part,head,first_sent,last_sent FROM batches WHERE seq>? ORDER BY seq LIMIT ?').all(seq, limit)
      .map(({ head, first_sent, last_sent, ...row }) => ({ ...row, kept: head !== '', first: Date.parse(first_sent), last: Date.parse(last_sent) }));
  }

  /** Messages sent before about this time may be on a page already, so each is compared with its day's page. */
  compare(now: number): void { this.set('compare_before', new Date(now + CLOCKS_MS).toISOString()); }

  /** The same, and this file doesn't know which of them were on a page that the owner has removed since. */
  unsure(now: number): void { this.compare(now); this.set('unsure_before', new Date(now).toISOString()); }

  /** The pages of this queue the owner removed, by their item: what was on them stays off, also once an older copy of the brain or of this file is put back. */
  removed(): Set<string> { return new Set(this.db.query<{ item: string }, []>('SELECT item FROM removed').all().map(row => row.item)); }

  setRemoved(items: ReadonlySet<string>): void {
    this.tx(() => {
      this.db.query('DELETE FROM removed').run();
      const add = this.db.query('INSERT INTO removed(item) VALUES(?)');
      for (const item of items) add.run(item);
    });
  }

  /** The pages this queue has saved to, also long ago: an older copy of this file still has their messages. */
  savedPages(): Array<{ day: string; part: number }> {
    return this.db.query<{ day: string; part: number }, [string]>('SELECT DISTINCT day,part FROM batches WHERE seq>CAST(? AS INTEGER)').all(this.get('asked_from') ?? '0');
  }

  /**
   * From here on another brain gets the messages: the ones that arrived before `at` stay here and wait, unless the
   * owner chooses another time than `chosen`, the one that was set when it began. What was on a page or in a
   * source he removed never comes along. That brain may have had these messages before, so they are compared with its pages.
   */
  moveOn(at: number, chosen: string | null): void {
    const removed = this.removed();
    const forget = this.db.query("UPDATE batches SET head='',text='',known='' WHERE day=? AND part=? AND saved_at IS NOT NULL");
    this.db.query("UPDATE batches SET head='',text='',known='' WHERE seq<=CAST(? AS INTEGER)").run(this.get('asked_from') ?? '0');
    for (const page of this.savedPages()) if (removed.has(itemOf(page))) forget.run(page.day, page.part);
    this.db.exec(`UPDATE messages SET batch=NULL,saved_at=NULL WHERE body<>'' AND batch IN (SELECT id FROM batches WHERE head<>'');
      DELETE FROM batches WHERE head<>'';`);
    this.beginAnew();
    this.unsure(at);
    this.set('moved', JSON.stringify({ at: new Date(at).toISOString(), chosen }));
  }

  /** When this brain took the messages over from another one, while that is why older ones are on none of its pages. */
  get movedAt(): string | null { const { at } = JSON.parse(this.get('moved') ?? '{}') as { at?: string }; return at && at === this.pagesFrom ? at : null; }

  /** From when on messages go onto pages, where the owner's setting is `chosen`. */
  pagesFromHere(chosen: string | null): string | null {
    const moved = JSON.parse(this.get('moved') ?? 'null') as { at: string; chosen: string | null } | null;
    if (!moved) return chosen;
    if (chosen !== moved.chosen) { this.set('moved', null); return chosen; }
    return chosen === 'later' || (chosen !== null && chosen > moved.at) ? chosen : moved.at;
  }

  /** The next page is the first of a new source: what was saved before is no longer asked about. */
  beginAnew(): void {
    this.set('asked_from', String(this.seq));
    this.set('compare_before', null);
    this.set('unsure_before', null);
    this.db.exec('DELETE FROM days; DELETE FROM removed;');
  }

  /** The brain doesn't have this batch any more: its messages wait again. */
  reopen(id: string): void {
    this.tx(() => {
      this.db.query('UPDATE messages SET batch=NULL, saved_at=NULL WHERE batch=?').run(id);
      this.db.query('DELETE FROM batches WHERE id=?').run(id);
    });
  }

  /** Everything this queue has put on a day's pages, as far as it still has the text. */
  savedText(day: string): string[] {
    return this.db.query<{ text: string; known: string }, [string]>('SELECT text,known FROM batches WHERE day=? AND saved_at IS NOT NULL').all(day).flatMap(row => [row.text, row.known]);
  }

  /** Why no page can be written at all, such as an archived source; null when that is over. */
  saveStopped(message: string | null, now: number = Date.now()): void {
    const before = JSON.parse(this.get('save_stopped') ?? 'null') as { since: number } | null;
    if (message !== null || before) this.set('save_stopped', message === null ? null : JSON.stringify({ message, since: before?.since ?? now }));
  }

  saveProblem(): { code: string; message: string; since: number } | null {
    const stopped = JSON.parse(this.get('save_stopped') ?? 'null') as { message: string; since: number } | null;
    if (stopped) return { code: 'save_stopped', ...stopped };
    const row = this.db.query<{ error_code: string; error_message: string; failing_since: number }, []>(
      'SELECT error_code,error_message,failing_since FROM batches WHERE saved_at IS NULL AND error_code IS NOT NULL ORDER BY failing_since LIMIT 1').get();
    if (row) return { code: row.error_code, message: row.error_message, since: row.failing_since };
    const unread = this.db.query<{ error: string; received_at: number }, []>('SELECT error,received_at FROM arrivals WHERE error IS NOT NULL ORDER BY id LIMIT 1').get();
    return unread && { code: 'unread_arrival', message: `${unread.error.startsWith(HISTORY_UNREAD) ? unread.error : 'GBrain could not read a message yet.'} It is kept and tried again.`, since: unread.received_at };
  }

  /** Forgets messages that have been on their page for KEEP_SAVED_DAYS, a few at a time. Their keys stay, so a late second delivery adds nothing. */
  async forgetSaved(now: number = Date.now()): Promise<number> {
    const before = now - KEEP_SAVED_DAYS * DAY_MS;
    let forgotten = 0;
    for (;;) {
      const n = await whenFree(() => this.tx(() => this.db.query(`UPDATE messages SET body='' WHERE id IN (SELECT id FROM messages WHERE saved_at<? AND body<>'' LIMIT ?)`).run(before, WRITE_AT_ONCE).changes
        + this.db.query(`UPDATE batches SET head='', text='', known='' WHERE ord IN (SELECT ord FROM batches WHERE saved_at<? AND head<>'' LIMIT ?)`).run(before, WRITE_AT_ONCE).changes));
      if (!n) break;
      forgotten += n;
      await Bun.sleep(0);
    }
    await whenFree(() => this.db.query('DELETE FROM runs WHERE started_at<?').run(before));
    return forgotten;
  }
}
