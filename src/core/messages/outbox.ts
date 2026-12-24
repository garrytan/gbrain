/**
 * Messages the owner sends through gbrain, and groups he creates with it. An app allows one connection at a time and the
 * collector holds it, so `gbrain messages send` puts the text here and the collector sends it.
 *
 * No text goes out twice and no group is created twice: each has the caller's own ID, the row says `sending` on disk
 * before anything leaves, and one that was cut off stays `unknown` for the owner to look at. Nothing goes out late
 * either: what the collector doesn't take in time counts as failed, whoever looks first.
 *
 * An agent can leave a draft for the owner. Sending one checks in the same transaction that it is still open and still
 * says what he approved, so a draft gives one message at most and never another text.
 */
import { randomBytes } from 'node:crypto';
import type { MessageQueue } from './queue.ts';

export type SendState = 'waiting' | 'sending' | 'sent' | 'failed' | 'unknown';
/** Why nothing went out, for programs; `message` says it in words. */
export type SendCode = 'not_connected' | 'no_connection_now' | 'no_account' | 'other_number' | 'group_not_joined' | 'draft_changed' | 'draft_closed' | 'cancelled' | 'refused' | 'id_used';
/** `to` is the chat as the app itself names it, once the message is on its way. A new group has `members`, its name in `text`, and in `to` its ID once it exists. */
export interface Outgoing { id: string; chat: string; to: string; text: string; members: string[] | null; state: SendState; message: string | null; code: SendCode | null; draft: string | null; wireId: string; at: number; deliveredAt: number | null; readAt: number | null }

/** A text an agent wrote and nobody has sent. It is `sent` while a send of it went out, may have or still can. */
export interface Draft { id: string; chat: string; text: string; by: string | null; at: number; state: 'open' | 'sent' | 'declined' }

/** Nothing was sent or left as a draft, and why. */
export class NotSent extends Error { constructor(readonly code: SendCode, message: string) { super(message); } }

/** A message another program sent, or a group it created, before gbrain took over; without `wireId` when it never learned WhatsApp's ID. */
export interface Earlier { id: string; chat: string; text: string; members: string[] | null; state: 'sent' | 'failed' | 'unknown'; message: string | null; wireId: string | null; at: number }

/** Stands in for the chat of a group that doesn't exist yet. */
export const NEW_GROUP = 'new group';
const newWireId = () => `3EB0${randomBytes(9).toString('hex').toUpperCase()}`;
const SCHEMA = `CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, chat TEXT NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL, message TEXT, wire_id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL, sent_to TEXT,
  delivered_at INTEGER, read_at INTEGER, members TEXT, code TEXT, draft TEXT);
  CREATE TABLE IF NOT EXISTS drafts (id TEXT PRIMARY KEY, chat TEXT NOT NULL, text TEXT NOT NULL, by TEXT, at INTEGER NOT NULL, declined INTEGER NOT NULL DEFAULT 0)`;
const FIELDS = 'id,chat,coalesce(sent_to,chat) AS "to",text,members,state,message,code,draft,wire_id AS wireId,at,delivered_at AS deliveredAt,read_at AS readAt';
/** How long a message may wait for the collector. */
export const TAKE_WITHIN_MS = 60_000;
/** A message from further ahead than this was asked for before the machine's clock was set back, so nobody knows how old it is. */
const AHEAD_MS = 5000;
export const NO_CONNECTION_NOW = 'The gbrain server has no connection to WhatsApp right now, so nothing was sent.';
const DRAFTS = `SELECT id,chat,text,by,at,CASE WHEN declined THEN 'declined' WHEN EXISTS (SELECT 1 FROM outbox WHERE draft=drafts.id AND state<>'failed') THEN 'sent' ELSE 'open' END AS state FROM drafts`;

type Row = Omit<Outgoing, 'members'> & { members: string | null };
const outgoing = (row: Row | null): Outgoing | null => row && { ...row, members: row.members === null ? null : JSON.parse(row.members) as string[] };
/** The same people in the same form, however they were named. */
const people = (members: readonly string[] | null): string | null => members && JSON.stringify([...new Set(members)].sort());

export class Outbox {
  constructor(private readonly queue: MessageQueue) {
    queue.db.exec(SCHEMA);
    // A queue from before groups could be created, or from before drafts.
    const missing = () => ['members', 'code', 'draft'].filter(name => !queue.db.query("SELECT 1 FROM pragma_table_info('outbox') WHERE name=?").get(name));
    if (missing().length) queue.tx(() => { for (const name of missing()) queue.db.exec(`ALTER TABLE outbox ADD COLUMN ${name} TEXT`); });
  }

  get(id: string, now: number = Date.now()): Outgoing | null {
    this.expire(now);
    return this.row(id);
  }

  private row(id: string): Outgoing | null {
    return outgoing(this.queue.db.query<Row, [string]>(`SELECT ${FIELDS} FROM outbox WHERE id=?`).get(id));
  }

  /** What the collector has not taken in time is over, also when the command that asked for it was killed. */
  private expire(now: number): void {
    this.queue.db.query("UPDATE outbox SET state='failed', code='no_connection_now', message=? WHERE state='waiting' AND (at<=? OR at>?)").run(NO_CONNECTION_NOW, now - TAKE_WITHIN_MS, now + AHEAD_MS);
  }

  /** Puts a message in; an ID that was used before gives what became of it. */
  add(id: string, chat: string, text: string, now: number = Date.now(), members: readonly string[] | null = null, draft: string | null = null): Outgoing {
    this.queue.db.query("INSERT INTO outbox(id,chat,text,state,wire_id,at,members,draft) VALUES(?,?,?,'waiting',?,?,?,?) ON CONFLICT(id) DO NOTHING")
      .run(id, chat, text, newWireId(), now, people(members), draft);
    const row = this.row(id)!;
    if (row.code === 'cancelled' && !row.chat) return row;
    // A person's hidden ID and phone number may have turned out to be one since.
    if (this.queue.resolve(row.chat) !== this.queue.resolve(chat) || row.text !== text || people(row.members) !== people(members)) throw new NotSent('id_used', `The ID "${id}" belongs to another message or group already, so nothing was ${members ? 'created' : 'sent'}.`);
    return row;
  }

  /**
   * Puts a message in that may go out: not into a group the owner has not written in, and from a draft only what it
   * says. `edited`: he changed the text himself, so only the recipient has to be the same.
   */
  send(id: string, chat: string, text: string, from: { draft: string; edited: boolean } | null = null, now: number = Date.now()): Outgoing {
    return this.queue.tx(() => {
      if (this.get(id, now)) return this.add(id, chat, text, now);
      this.mayWriteIn(chat);
      if (from) {
        const draft = this.draft(from.draft);
        if (draft?.state !== 'open') throw new NotSent('draft_closed', draft?.state === 'sent' ? 'This draft was sent already, so nothing was sent.' : 'This draft is not open, so nothing was sent.');
        if (this.queue.resolve(draft.chat) !== this.queue.resolve(chat) || (!from.edited && draft.text !== text)) throw new NotSent('draft_changed', 'This draft says something else by now, so nothing was sent. Look at it again.');
      }
      return this.add(id, chat, text, now, null, from?.draft ?? null);
    });
  }

  /** Whether the owner has written in a group, or created it through gbrain; a person can always be written to. */
  writable(chat: string): boolean {
    return !chat.endsWith('@g.us') || !!this.queue.db.query("SELECT 1 FROM joined WHERE chat=?1 UNION SELECT 1 FROM outbox WHERE members IS NOT NULL AND state='sent' AND sent_to=?1").get(this.queue.resolve(chat));
  }

  private mayWriteIn(chat: string): void {
    if (!this.writable(chat)) throw new NotSent('group_not_joined', 'You have not written in this group yet, so nothing was sent. Write there once from your phone first.');
  }

  /** Makes an ID unusable, so that a send which arrives late can't go out; one that was taken for sending stays as it is. */
  cancel(id: string, now: number = Date.now()): Outgoing {
    return this.queue.tx(() => {
      this.queue.db.query("INSERT INTO outbox(id,chat,text,state,message,code,wire_id,at) VALUES(?1,'','','failed',?2,'cancelled',?3,?4) ON CONFLICT(id) DO UPDATE SET state='failed', message=?2, code='cancelled' WHERE state='waiting'")
        .run(id, 'This was cancelled before it was sent.', newWireId(), now);
      return this.get(id, now)!;
    });
  }

  draft(id: string): Draft | null { return this.queue.db.query<Draft, [string]>(`${DRAFTS} WHERE id=?`).get(id); }

  /** Drafts that are still open, newest first. */
  openDrafts(now: number = Date.now()): Draft[] {
    this.expire(now);
    return this.queue.db.query<Draft, []>(`SELECT * FROM (${DRAFTS}) WHERE state='open' ORDER BY at DESC, id`).all();
  }

  /** Leaves a draft, or puts another text or recipient into one that is still open. */
  leaveDraft({ id, chat, text, by }: Pick<Draft, 'id' | 'chat' | 'text' | 'by'>, now: number = Date.now()): Draft {
    return this.queue.tx(() => {
      this.expire(now);
      this.mayWriteIn(chat);
      const before = this.draft(id);
      if (before && before.state !== 'open') throw new NotSent('draft_closed', `This draft was ${before.state} already. Leave a new one under another ID.`);
      this.queue.db.query('INSERT INTO drafts(id,chat,text,by,at) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(id) DO UPDATE SET chat=?2, text=?3, by=?4, at=?5').run(id, chat, text, by, now);
      return this.draft(id)!;
    });
  }

  /** Closes an open draft for good. */
  decline(id: string, now: number = Date.now()): Draft {
    return this.queue.tx(() => {
      this.expire(now);
      const draft = this.draft(id);
      if (!draft || draft.state === 'sent') throw new NotSent('draft_closed', draft ? 'This draft was sent already.' : 'There is no draft with this ID.');
      this.queue.db.query('UPDATE drafts SET declined=1 WHERE id=?').run(id);
      return this.draft(id)!;
    });
  }

  /** The messages sent to a chat, or meant to be, since `since`. `ids`: every ID the chat goes by. */
  to(ids: readonly string[], since: number, now: number = Date.now()): Outgoing[] {
    this.expire(now);
    const list = JSON.stringify(ids);
    return this.queue.db.query<Row, [string, number]>(`SELECT ${FIELDS} FROM outbox WHERE members IS NULL AND at>=?2 AND (chat IN (SELECT value FROM json_each(?1)) OR sent_to IN (SELECT value FROM json_each(?1))) ORDER BY at DESC, rowid DESC`)
      .all(list, since).map(row => outgoing(row)!);
  }

  /** Puts a new group in, by the same rules. */
  addGroup(id: string, name: string, members: readonly string[], now?: number): Outgoing { return this.add(id, NEW_GROUP, name, now, members); }

  /** Takes over what another program sent, so that none of its IDs sends again here. */
  takeOver(rows: readonly Earlier[]): void {
    const add = this.queue.db.query('INSERT INTO outbox(id,chat,text,state,message,wire_id,at,sent_to,members) VALUES(?,?,?,?,?,?,?,?,?)');
    for (const row of rows) add.run(row.id, row.members ? NEW_GROUP : row.chat, row.text, row.state, row.message, row.wireId ?? newWireId(), row.at, row.chat, people(row.members));
  }

  /** Takes the next message for sending; from here on it counts as possibly sent. */
  take(now: number = Date.now()): Outgoing | null {
    return this.queue.tx(() => {
      this.expire(now);
      const next = outgoing(this.queue.db.query<Row, []>(`SELECT ${FIELDS} FROM outbox WHERE state='waiting' ORDER BY at,rowid LIMIT 1`).get());
      if (next) this.settle(next.id, 'sending', null);
      return next;
    });
  }

  /** The end of a send. It changes nothing when the other side's phone has already said that it has the message. */
  settle(id: string, state: SendState, message: string | null, code: SendCode | null = null): void {
    this.queue.db.query("UPDATE outbox SET state=?, message=?, code=? WHERE id=? AND state IN ('waiting','sending')").run(state, message, code, id);
  }

  /** Who the message goes to, written down before it leaves. */
  goesTo(id: string, to: string): void { this.queue.db.query('UPDATE outbox SET sent_to=? WHERE id=?').run(to, id); }

  /** Takes a message back that the collector has not taken; false when it has. */
  withdraw(id: string, message: string): boolean {
    return this.queue.db.query("UPDATE outbox SET state='failed', code='no_connection_now', message=? WHERE id=? AND state='waiting'").run(message, id).changes > 0;
  }

  /** Takes back whatever still waits, for a login that has just been linked: it was asked for under the one before. */
  withdrawAll(message: string): void {
    this.queue.db.query("UPDATE outbox SET state='failed', code='cancelled', message=? WHERE state='waiting'").run(message);
  }

  /** After a start: whatever was being sent then may or may not have gone out. */
  cutOff(): void {
    this.queue.db.query("UPDATE outbox SET state='unknown', message=CASE WHEN members IS NULL THEN 'GBrain stopped while it was sending this. Look at the chat before you send it again.' ELSE 'GBrain stopped while it was creating this group. Look in WhatsApp before you try again.' END WHERE state='sending'").run();
  }

  /** The other side's phone says it has the message, or that it was read; in a group the first one to say so counts. */
  receipt(id: string, read: boolean, at: number): void {
    this.queue.db.query(`UPDATE outbox SET delivered_at=coalesce(delivered_at,?1)${read ? ', read_at=coalesce(read_at,?1)' : ''}, state='sent', message=NULL, code=NULL WHERE id=?2`).run(at, id);
  }

  /** The message that went out, or may have, under this ID of the app. */
  leftAs(wireId: string): Outgoing | null {
    return outgoing(this.queue.db.query<Row, [string]>(`SELECT ${FIELDS} FROM outbox WHERE wire_id=? AND members IS NULL AND state IN ('sending','sent','unknown')`).get(wireId));
  }
}
