/**
 * Messages the owner sends through gbrain, and groups he creates with it. An app allows one connection at a time and the
 * collector holds it, so `gbrain messages send` puts the text here and the collector sends it.
 *
 * No text goes out twice and no group is created twice: each has the caller's own ID, the row says `sending` on disk
 * before anything leaves, and one that was cut off stays `unknown` for the owner to look at. Nothing goes out late
 * either: what the collector doesn't take in time is withdrawn.
 */
import { randomBytes } from 'node:crypto';
import type { MessageQueue } from './queue.ts';

export type SendState = 'waiting' | 'sending' | 'sent' | 'failed' | 'unknown';
/** `to` is the chat as the app itself names it, once the message is on its way. A new group has `members`, its name in `text`, and in `to` its ID once it exists. */
export interface Outgoing { id: string; chat: string; to: string; text: string; members: string[] | null; state: SendState; message: string | null; wireId: string; at: number; deliveredAt: number | null; readAt: number | null }

/** A message another program sent, or a group it created, before gbrain took over; without `wireId` when it never learned WhatsApp's ID. */
export interface Earlier { id: string; chat: string; text: string; members: string[] | null; state: 'sent' | 'failed' | 'unknown'; message: string | null; wireId: string | null; at: number }

/** Stands in for the chat of a group that doesn't exist yet. */
export const NEW_GROUP = 'new group';
const newWireId = () => `3EB0${randomBytes(9).toString('hex').toUpperCase()}`;
const SCHEMA = `CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, chat TEXT NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL, message TEXT, wire_id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL, sent_to TEXT,
  delivered_at INTEGER, read_at INTEGER, members TEXT)`;
const FIELDS = 'id,chat,coalesce(sent_to,chat) AS "to",text,members,state,message,wire_id AS wireId,at,delivered_at AS deliveredAt,read_at AS readAt';
/** How long a message may wait for the collector. */
export const TAKE_WITHIN_MS = 60_000;
/** A message from further ahead than this was asked for before the machine's clock was set back, so nobody knows how old it is. */
const AHEAD_MS = 5000;
export const NO_CONNECTION_NOW = 'The gbrain server has no connection to WhatsApp right now, so nothing was sent.';

type Row = Omit<Outgoing, 'members'> & { members: string | null };
const outgoing = (row: Row | null): Outgoing | null => row && { ...row, members: row.members === null ? null : JSON.parse(row.members) as string[] };
/** The same people in the same form, however they were named. */
const people = (members: readonly string[] | null): string | null => members && JSON.stringify([...new Set(members)].sort());

export class Outbox {
  constructor(private readonly queue: MessageQueue) {
    queue.db.exec(SCHEMA);
    // A queue from before groups could be created.
    const isNew = () => !!queue.db.query("SELECT 1 FROM pragma_table_info('outbox') WHERE name='members'").get();
    if (!isNew()) queue.tx(() => { if (!isNew()) queue.db.exec('ALTER TABLE outbox ADD COLUMN members TEXT'); });
  }

  get(id: string): Outgoing | null {
    return outgoing(this.queue.db.query<Row, [string]>(`SELECT ${FIELDS} FROM outbox WHERE id=?`).get(id));
  }

  /** Puts a message in; an ID that was used before gives what became of it. */
  add(id: string, chat: string, text: string, now: number = Date.now(), members: readonly string[] | null = null): Outgoing {
    this.queue.db.query("INSERT INTO outbox(id,chat,text,state,wire_id,at,members) VALUES(?,?,?,'waiting',?,?,?) ON CONFLICT(id) DO NOTHING")
      .run(id, chat, text, newWireId(), now, people(members));
    const row = this.get(id)!;
    // A person's hidden ID and phone number may have turned out to be one since.
    if (this.queue.resolve(row.chat) !== this.queue.resolve(chat) || row.text !== text || people(row.members) !== people(members)) throw new Error(`The ID "${id}" belongs to another message or group already, so nothing was ${members ? 'created' : 'sent'}.`);
    return row;
  }

  /** Puts a new group in, by the same rules. */
  addGroup(id: string, name: string, members: readonly string[], now?: number): Outgoing { return this.add(id, NEW_GROUP, name, now, members); }

  /** Takes over what another program sent, so that none of its IDs sends again here. */
  takeOver(rows: readonly Earlier[]): void {
    const add = this.queue.db.query('INSERT INTO outbox(id,chat,text,state,message,wire_id,at,sent_to,members) VALUES(?,?,?,?,?,?,?,?,?)');
    for (const row of rows) add.run(row.id, row.members ? NEW_GROUP : row.chat, row.text, row.state, row.message, row.wireId ?? newWireId(), row.at, row.chat, people(row.members));
  }

  /** What was not taken in time is over for good. */
  private expire(now: number): void {
    this.queue.db.query("UPDATE outbox SET state='failed', message=? WHERE state='waiting' AND (at<=? OR at>?)").run(NO_CONNECTION_NOW, now - TAKE_WITHIN_MS, now + AHEAD_MS);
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
  settle(id: string, state: SendState, message: string | null): void {
    this.queue.db.query("UPDATE outbox SET state=?, message=? WHERE id=? AND state IN ('waiting','sending')").run(state, message, id);
  }

  /** Who the message goes to, written down before it leaves. */
  goesTo(id: string, to: string): void { this.queue.db.query('UPDATE outbox SET sent_to=? WHERE id=?').run(to, id); }

  /** Takes a message back that the collector has not taken; false when it has. */
  withdraw(id: string, message: string): boolean {
    return this.queue.db.query("UPDATE outbox SET state='failed', message=? WHERE id=? AND state='waiting'").run(message, id).changes > 0;
  }

  /** Takes back whatever still waits, for a login that has just been linked: it was asked for under the one before. */
  withdrawAll(message: string): void {
    this.queue.db.query("UPDATE outbox SET state='failed', message=? WHERE state='waiting'").run(message);
  }

  /** After a start: whatever was being sent then may or may not have gone out. */
  cutOff(): void {
    this.queue.db.query("UPDATE outbox SET state='unknown', message=CASE WHEN members IS NULL THEN 'GBrain stopped while it was sending this. Look at the chat before you send it again.' ELSE 'GBrain stopped while it was creating this group. Look in WhatsApp before you try again.' END WHERE state='sending'").run();
  }

  /** The other side's phone says it has the message, or that it was read; in a group the first one to say so counts. */
  receipt(id: string, read: boolean, at: number): void {
    this.queue.db.query(`UPDATE outbox SET delivered_at=coalesce(delivered_at,?1)${read ? ', read_at=coalesce(read_at,?1)' : ''}, state='sent', message=NULL WHERE id=?2`).run(at, id);
  }

  /** The message that went out, or may have, under this ID of the app. */
  leftAs(wireId: string): Outgoing | null {
    return outgoing(this.queue.db.query<Row, [string]>(`SELECT ${FIELDS} FROM outbox WHERE wire_id=? AND members IS NULL AND state IN ('sending','sent','unknown')`).get(wireId));
  }
}
