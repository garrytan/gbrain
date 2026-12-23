/**
 * Messages the owner sends through gbrain. An app allows one connection at a time and the collector holds it, so
 * `gbrain messages send` puts the text here and the collector sends it.
 *
 * No text goes out twice: each has the caller's own ID, the row says `sending` on disk before anything leaves, and one
 * whose sending was cut off stays `unknown` for the owner to look at. Nothing goes out late either: what the collector
 * doesn't take in time is withdrawn.
 */
import { randomBytes } from 'node:crypto';
import type { MessageQueue } from './queue.ts';

export type SendState = 'waiting' | 'sending' | 'sent' | 'failed' | 'unknown';
/** `to` is the chat as the app itself names it, once the message is on its way. */
export interface Outgoing { id: string; chat: string; to: string; text: string; state: SendState; message: string | null; wireId: string; at: number; deliveredAt: number | null; readAt: number | null }

/** A message another program sent before gbrain took over; without `wireId` when it never learned WhatsApp's ID. */
export interface Earlier { id: string; chat: string; text: string; state: 'sent' | 'failed' | 'unknown'; message: string | null; wireId: string | null; at: number }

const newWireId = () => `3EB0${randomBytes(9).toString('hex').toUpperCase()}`;
const SCHEMA = `CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, chat TEXT NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL, message TEXT, wire_id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL, sent_to TEXT,
  delivered_at INTEGER, read_at INTEGER)`;
const FIELDS = 'id,chat,coalesce(sent_to,chat) AS "to",text,state,message,wire_id AS wireId,at,delivered_at AS deliveredAt,read_at AS readAt';
/** How long a message may wait for the collector. */
export const TAKE_WITHIN_MS = 60_000;

export class Outbox {
  constructor(private readonly queue: MessageQueue) { queue.db.exec(SCHEMA); }

  get(id: string): Outgoing | null {
    return this.queue.db.query<Outgoing, [string]>(`SELECT ${FIELDS} FROM outbox WHERE id=?`).get(id);
  }

  /** Puts a message in; an ID that was used before gives what became of it. */
  add(id: string, chat: string, text: string, now: number = Date.now()): Outgoing {
    this.queue.db.query("INSERT INTO outbox(id,chat,text,state,wire_id,at) VALUES(?,?,?,'waiting',?,?) ON CONFLICT(id) DO NOTHING")
      .run(id, chat, text, newWireId(), now);
    const row = this.get(id)!;
    if (row.chat !== chat || row.text !== text) throw new Error(`The ID "${id}" belongs to another message already, so nothing was sent.`);
    return row;
  }

  /** Takes over what another program sent, so that none of its IDs sends again here. */
  takeOver(rows: readonly Earlier[]): void {
    const add = this.queue.db.query('INSERT INTO outbox(id,chat,text,state,message,wire_id,at,sent_to) VALUES(?1,?2,?3,?4,?5,?6,?7,?2)');
    for (const row of rows) add.run(row.id, row.chat, row.text, row.state, row.message, row.wireId ?? newWireId(), row.at);
  }

  /** Takes the next message for sending; from here on it counts as possibly sent. */
  take(now: number = Date.now()): Outgoing | null {
    return this.queue.tx(() => {
      const next = this.queue.db.query<Outgoing, [number]>(`SELECT ${FIELDS} FROM outbox WHERE state='waiting' AND at>? ORDER BY at,rowid LIMIT 1`).get(now - TAKE_WITHIN_MS);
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
    this.queue.db.query("UPDATE outbox SET state='unknown', message='GBrain stopped while it was sending this. Look at the chat before you send it again.' WHERE state='sending'").run();
  }

  /** The other side's phone says it has the message, or that it was read; in a group the first one to say so counts. */
  receipt(id: string, read: boolean, at: number): void {
    this.queue.db.query(`UPDATE outbox SET delivered_at=coalesce(delivered_at,?1)${read ? ', read_at=coalesce(read_at,?1)' : ''}, state='sent', message=NULL WHERE id=?2`).run(at, id);
  }

  /** The message that went out, or may have, under this ID of the app. */
  leftAs(wireId: string): Outgoing | null {
    return this.queue.db.query<Outgoing, [string]>(`SELECT ${FIELDS} FROM outbox WHERE wire_id=? AND state IN ('sending','sent','unknown')`).get(wireId);
  }
}
