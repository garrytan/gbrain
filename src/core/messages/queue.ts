/**
 * The messages a chat app handed over, on disk from the moment they arrive until 30 days after they are on a page.
 *
 * WhatsApp and Signal deliver each message once, so a collector puts it here BEFORE it lets the app know it arrived
 * (`receive` returns only after the write is on disk, `synchronous=FULL`), and nothing leaves the queue before its page
 * write committed. One SQLite file per app under `~/.gbrain/messages/<app>/`, mode 0600. It has no size limit: a full
 * disk is an error the collector reports and stops on, never a reason to drop a message.
 *
 * Saving works in batches (save.ts): a batch's text, page and request ID are fixed here before the first attempt, so a
 * retry after a crash sends the same request again and `append_page` adds the text once.
 */
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gbrainPath } from '../config.ts';
import type { ChatMessage, MessageApp } from './types.ts';

export const KEEP_SAVED_DAYS = 30;
const DAY_MS = 86_400_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, chat TEXT NOT NULL, sent_at TEXT NOT NULL,
  body TEXT NOT NULL, received_at INTEGER NOT NULL, batch TEXT, saved_at INTEGER, held INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS messages_waiting ON messages(id) WHERE batch IS NULL AND held=0;
CREATE INDEX IF NOT EXISTS messages_held ON messages(chat) WHERE held=1;
CREATE INDEX IF NOT EXISTS messages_batch ON messages(batch) WHERE batch IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_saved ON messages(saved_at) WHERE saved_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_of_chat ON messages(chat,sent_at,id) WHERE body<>'';
CREATE TABLE IF NOT EXISTS arrivals (
  id INTEGER PRIMARY KEY AUTOINCREMENT, raw TEXT NOT NULL, plain BLOB, received_at INTEGER NOT NULL, error TEXT);
CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY, ord INTEGER NOT NULL, slug TEXT NOT NULL, mode TEXT NOT NULL, head TEXT NOT NULL, text TEXT NOT NULL,
  created_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_try_at INTEGER NOT NULL DEFAULT 0,
  error_code TEXT, error_message TEXT, failing_since INTEGER, saved_at INTEGER);
CREATE INDEX IF NOT EXISTS batches_open ON batches(ord) WHERE saved_at IS NULL;
CREATE TABLE IF NOT EXISTS people (chat TEXT NOT NULL, sender TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (chat, sender));
CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, page_key TEXT NOT NULL, name TEXT, is_group INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS joined (chat TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS pages (slug TEXT PRIMARY KEY, bytes INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS aliases (alias TEXT PRIMARY KEY, chat TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, started_at INTEGER NOT NULL, finished_at INTEGER, ok INTEGER, code TEXT, message TEXT, received INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

export interface QueuedMessage { id: number; message: ChatMessage }

export interface Batch {
  /** The page write's request ID. */
  id: string;
  slug: string;
  /** `create` makes the page with this batch as its first messages; `append` adds to it. */
  mode: 'create' | 'append';
  /** The page's frontmatter and heading, used by `create`. */
  head: string;
  text: string;
  createdAt: number;
  attempts: number;
}

export function messagesDir(app: MessageApp, root: string = gbrainPath('messages')): string {
  return join(root, app);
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

export function openQueue(app: MessageApp, root?: string): MessageQueue {
  return new MessageQueue(app, join(messagesDir(app, root), 'queue.sqlite'));
}

export class MessageQueue {
  readonly db: Database;

  constructor(readonly app: MessageApp, readonly path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec('PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    this.db.exec(SCHEMA);
    if (path !== ':memory:') chmodSync(path, 0o600);
  }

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
      this.db.query('UPDATE messages SET chat=? WHERE chat=? AND batch IS NULL').run(target, alias);
    });
  }

  /** The chat an ID stands for: itself unless it is a known alias. */
  resolve(id: string): string {
    return this.db.query<{ chat: string }, [string]>('SELECT chat FROM aliases WHERE alias=?').get(id)?.chat ?? id;
  }

  /**
   * Puts messages on disk; returns how many were new. A message delivered twice counts once. Messages of a group in
   * which the owner has written nothing yet are held: they stay here, without an end, and all go to their pages once he
   * writes there or `releaseHeld` is called.
   */
  receive(messages: readonly ChatMessage[], now: number = Date.now()): number {
    if (!messages.length) return 0;
    const insert = this.db.query('INSERT INTO messages(key,chat,sent_at,body,received_at,held) VALUES(?1,?2,?3,?4,?5,?6 AND NOT EXISTS (SELECT 1 FROM joined WHERE chat=?2)) ON CONFLICT(key) DO NOTHING');
    const person = this.db.query('INSERT INTO people(chat,sender,name) VALUES(?,?,?) ON CONFLICT(chat,sender) DO UPDATE SET name=excluded.name');
    return this.tx(() => {
      let added = 0;
      for (const message of messages) {
        if (![message.sentAt, message.change?.sentAt ?? message.sentAt].every(at => Number.isFinite(Date.parse(at)))) throw new Error(`message without a valid time from ${this.app}`);
        const chat = this.resolve(message.chat);
        if (message.group && message.direction === 'out') this.join(chat);
        const fresh = insert.run(message.key, chat, new Date(message.sentAt).toISOString(), JSON.stringify(message), now, message.group ? 1 : 0).changes > 0;
        if (!fresh) continue;
        added++;
        if (message.direction === 'in' && message.sender && message.senderName) person.run(chat, message.sender, message.senderName);
      }
      return added;
    });
  }

  private join(chat: string): void {
    if (this.db.query('INSERT OR IGNORE INTO joined(chat) VALUES(?)').run(chat).changes) this.db.query('UPDATE messages SET held=0 WHERE chat=? AND held=1').run(chat);
  }

  /** Every held message goes to its page too, for an owner who wants all his groups. */
  releaseHeld(): void { this.db.query('UPDATE messages SET held=0 WHERE held=1').run(); }

  /** Groups the owner has written nothing in, with messages that are held for them. */
  heldGroups(): number { return this.db.query<{ n: number }, []>('SELECT count(DISTINCT chat) AS n FROM messages WHERE held=1').get()!.n; }

  heldCount(): number { return this.db.query<{ n: number }, []>('SELECT count(*) AS n FROM messages WHERE held=1').get()!.n; }

  waiting(limit: number, afterId = 0): QueuedMessage[] {
    return this.db.query<{ id: number; chat: string; body: string }, [number, number]>('SELECT id,chat,body FROM messages WHERE batch IS NULL AND held=0 AND id>? ORDER BY id LIMIT ?')
      .all(afterId, limit).map(row => ({ id: row.id, message: { ...JSON.parse(row.body) as ChatMessage, chat: row.chat } }));
  }

  /** Messages on their way to a page; held ones aren't. */
  unsavedCount(): number {
    return this.db.query<{ n: number }, []>('SELECT (SELECT count(*) FROM messages WHERE saved_at IS NULL AND held=0) + (SELECT count(*) FROM arrivals) AS n').get()!.n;
  }

  /** Puts what the app sent on disk as it is, before the app hears that it arrived; `readArrivals` turns it into messages. */
  arrive(raw: string, plain: Uint8Array | null, now: number = Date.now()): void {
    this.db.query('INSERT INTO arrivals(raw,plain,received_at) VALUES(?,?,?)').run(raw, plain, now);
  }

  /**
   * Turns arrivals into messages, oldest first; each is gone from here in the same transaction that adds its messages.
   * One that can't be read stays with its reason and is tried again at the next start (`retry`).
   */
  async readArrivals(read: (arrival: { raw: string; plain: Uint8Array | null; receivedAt: number }) => Promise<ChatMessage[]> | ChatMessage[],
    opts: { retry?: boolean; now?: number } = {}): Promise<{ added: number; unread: number }> {
    let added = 0;
    let unread = 0;
    for (let after = 0;;) {
      const row = this.db.query<{ id: number; raw: string; plain: Uint8Array | null; received_at: number }, [number]>(
        `SELECT id,raw,plain,received_at FROM arrivals WHERE id>? ${opts.retry ? '' : 'AND error IS NULL'} ORDER BY id LIMIT 1`).get(after);
      if (!row) return { added, unread };
      after = row.id;
      try {
        const messages = await read({ raw: row.raw, plain: row.plain, receivedAt: row.received_at });
        this.tx(() => {
          added += this.receive(messages, opts.now);
          this.db.query('DELETE FROM arrivals WHERE id=?').run(row.id);
        });
      } catch (error) {
        unread++;
        this.db.query('UPDATE arrivals SET error=? WHERE id=?').run(error instanceof Error ? error.message : String(error), row.id);
      }
    }
  }

  /** What the app sent that is no message yet. */
  arrivalCount(): number { return this.db.query<{ n: number }, []>('SELECT count(*) AS n FROM arrivals').get()!.n; }

  sentAt(key: string): string | null {
    return this.db.query<{ sent_at: string }, [string]>('SELECT sent_at FROM messages WHERE key=?').get(key)?.sent_at ?? null;
  }

  newestSentAt(): string | null {
    const kept = this.db.query<{ at: string | null }, []>('SELECT max(sent_at) AS at FROM messages').get()!.at;
    const before = this.get('newest_sent_at');
    return kept && before ? (kept > before ? kept : before) : kept ?? before;
  }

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

  /** Slugs with a batch that isn't saved yet: later messages of that page wait behind it. */
  openSlugs(): Set<string> {
    return new Set(this.db.query<{ slug: string }, []>('SELECT DISTINCT slug FROM batches WHERE saved_at IS NULL').all().map(r => r.slug));
  }

  /** Bytes this queue has put on a page, or null when it has not started that page. */
  pageBytes(slug: string): number | null {
    return this.db.query<{ bytes: number }, [string]>('SELECT bytes FROM pages WHERE slug=?').get(slug)?.bytes ?? null;
  }

  addBatch(input: { slug: string; mode: Batch['mode']; head: string; text: string; ids: readonly number[] }, now: number): void {
    const id = randomUUID();
    this.db.query('INSERT INTO batches(id,ord,slug,mode,head,text,created_at) VALUES(?,(SELECT coalesce(max(ord),0)+1 FROM batches),?,?,?,?,?)')
      .run(id, input.slug, input.mode, input.head, input.text, now);
    this.db.query('INSERT INTO pages(slug,bytes) VALUES(?,?) ON CONFLICT(slug) DO UPDATE SET bytes=bytes+excluded.bytes')
      .run(input.slug, Buffer.byteLength(input.text, 'utf8'));
    const mark = this.db.query('UPDATE messages SET batch=? WHERE id=? AND batch IS NULL');
    for (const message of input.ids) if (mark.run(id, message).changes !== 1) throw new Error('a waiting message was taken by another save');
  }

  /** Batches whose turn it is, oldest first. A batch waits while an earlier one of its page waits, so a page keeps its order. */
  dueBatches(now: number): Batch[] {
    return this.db.query<{ id: string; slug: string; mode: Batch['mode']; head: string; text: string; created_at: number; attempts: number }, [number]>(
      `SELECT id,slug,mode,head,text,created_at,attempts FROM batches b WHERE saved_at IS NULL AND next_try_at<=?1
         AND NOT EXISTS (SELECT 1 FROM batches e WHERE e.saved_at IS NULL AND e.slug=b.slug AND e.ord<b.ord AND e.next_try_at>?1) ORDER BY ord`).all(now)
      .map(({ created_at, ...row }) => ({ ...row, createdAt: created_at }));
  }

  /** The attempt goes on disk before the page write, so a crash in between counts as an attempt. */
  startAttempt(id: string): void { this.db.query('UPDATE batches SET attempts=attempts+1 WHERE id=?').run(id); }

  batchSaved(id: string, now: number): void {
    this.tx(() => {
      this.db.query('UPDATE batches SET saved_at=?, error_code=NULL, error_message=NULL, failing_since=NULL WHERE id=?').run(now, id);
      this.db.query('UPDATE messages SET saved_at=? WHERE batch=?').run(now, id);
    });
  }

  batchFailed(id: string, error: { code: string; message: string }, nextTryAt: number, now: number): void {
    this.db.query('UPDATE batches SET error_code=?, error_message=?, next_try_at=?, failing_since=coalesce(failing_since,?) WHERE id=?')
      .run(error.code, error.message, nextTryAt, now, id);
  }

  /** The same text under a new request ID, for a write that ended without changing anything. */
  resubmit(id: string, mode: Batch['mode']): void {
    this.tx(() => {
      const next = randomUUID();
      this.db.query('UPDATE batches SET id=?, mode=? WHERE id=?').run(next, mode, id);
      this.db.query('UPDATE messages SET batch=? WHERE batch=?').run(next, id);
    });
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
    const unread = this.db.query<{ received_at: number }, []>('SELECT received_at FROM arrivals WHERE error IS NOT NULL ORDER BY id LIMIT 1').get();
    return unread && { code: 'unread_arrival', message: 'GBrain could not read a message yet. It is kept and tried again.', since: unread.received_at };
  }

  /** Forgets messages that have been on their page for KEEP_SAVED_DAYS. Their keys stay, so a late second delivery adds nothing. */
  forgetSaved(now: number = Date.now()): number {
    const before = now - KEEP_SAVED_DAYS * DAY_MS;
    return this.tx(() => {
      const newest = this.newestSentAt();
      if (newest) this.set('newest_sent_at', newest);
      const n = this.db.query(`UPDATE messages SET body='' WHERE saved_at<? AND body<>''`).run(before).changes;
      this.db.query('DELETE FROM batches WHERE saved_at<?').run(before);
      this.db.query('DELETE FROM runs WHERE started_at<?').run(before);
      return n;
    });
  }
}
