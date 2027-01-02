/**
 * WhatsApp's saved login, in the same SQLite file as the messages it receives, each value encrypted with the app's key.
 *
 * Reading a message changes the login's keys, and with the changed keys that message can't be read a second time. So a
 * decryption writes down what each key was before (`undo`), and clears that in the transaction that puts the message on
 * disk. If the process dies in between, `rollBack` returns the old keys at the next start: WhatsApp was never told that
 * the message arrived, sends it again, and it can be read.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { MessageQueue } from '../queue.ts';
import { turnOn } from '../status.ts';

/** The parts of Baileys this file uses; the package is loaded at run time (../packages.ts). */
export interface BaileysLogin {
  BufferJSON: { replacer(key: string, value: unknown): unknown; reviver(key: string, value: unknown): unknown };
  initAuthCreds(): Creds;
  proto: { Message: { AppStateSyncKeyData: { fromObject(value: unknown): unknown } } };
}
export type Creds = Record<string, unknown> & { me?: { id: string; lid?: string; name?: string }; registered?: boolean };
export type KeyData = Record<string, Record<string, unknown> | undefined>;
export interface KeyStore {
  get(type: string, ids: string[]): Promise<Record<string, unknown>>;
  set(data: KeyData): Promise<void>;
  clear(): Promise<void>;
  list(type: string): AsyncIterable<[string, unknown]>;
  listIds(type: string): AsyncIterable<string>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS login (type TEXT NOT NULL, id TEXT NOT NULL, value BLOB NOT NULL, PRIMARY KEY (type, id));
CREATE TABLE IF NOT EXISTS undo (n INTEGER PRIMARY KEY AUTOINCREMENT, step INTEGER NOT NULL, type TEXT NOT NULL, id TEXT NOT NULL, value BLOB);
`;
const CREDS = '';
/** What a decryption uses up or moves on, so that its message can't be read a second time. All else it may learn on the way stays. */
const USED_UP: ReadonlySet<string> = new Set(['session', 'sender-key', 'pre-key', 'identity-key']);

/** AES-256-GCM; `name` is bound to the value, so a row can't be moved to another place unnoticed. */
export function sealWith(key: Uint8Array, name: string, text: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 }).setAAD(Buffer.from(name));
  return Buffer.concat([iv, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]);
}

export function openWith(key: Uint8Array, name: string, sealed: Uint8Array): string {
  const bytes = Buffer.from(sealed);
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(name)).setAuthTag(bytes.subarray(-16));
  return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8');
}

export class WhatsAppLogin {
  readonly creds: Creds;
  readonly keys: KeyStore;
  private readonly step = new AsyncLocalStorage<{ id: number; settled: Promise<void> }>();
  private steps = 0;
  /** The keys a decryption has changed whose message isn't on disk yet, each with what settles once it is. */
  private readonly unsettled = new Map<string, { step: number; settled: Promise<void> }>();

  /** `onWriteFailed` must not return: the caller ends the process, so that WhatsApp isn't told a message arrived. */
  constructor(private readonly queue: MessageQueue, private readonly key: Uint8Array, private readonly baileys: BaileysLogin,
    private readonly onWriteFailed: (error: unknown) => never) {
    if (key.length !== 32) throw new Error('The key of the WhatsApp login must have 32 bytes.');
    queue.db.exec(SCHEMA);
    this.rollBack();
    this.creds = this.read('creds', CREDS) as Creds | undefined ?? baileys.initAuthCreds();
    this.keys = {
      get: async (type, ids) => (await this.settled({ [type]: ids }), Object.fromEntries(ids.map(id => [id, this.read(type, id)] as const).filter(([, value]) => value !== undefined))),
      set: async data => {
        await this.settled(Object.fromEntries(Object.entries(data).map(([type, records]) => [type, Object.keys(records ?? {})])));
        this.write(data);
      },
      clear: async () => { queue.db.query("DELETE FROM login WHERE type<>'creds'").run(); },
      list: type => this.list(type),
      listIds: type => this.listIds(type),
    };
  }

  private value(type: string, id: string, sealed: Uint8Array): unknown {
    const value: unknown = JSON.parse(openWith(this.key, `${type}/${id}`, sealed), this.baileys.BufferJSON.reviver);
    return type === 'app-state-sync-key' && value ? this.baileys.proto.Message.AppStateSyncKeyData.fromObject(value) : value;
  }

  read(type: string, id: string): unknown {
    const row = this.queue.db.query<{ value: Uint8Array }, [string, string]>('SELECT value FROM login WHERE type=? AND id=?').get(type, id);
    return row ? this.value(type, id, row.value) : undefined;
  }

  private async *list(type: string): AsyncGenerator<[string, unknown]> {
    for await (const id of this.listIds(type)) yield [id, this.read(type, id)];
  }

  private async *listIds(type: string): AsyncGenerator<string> {
    for (const row of this.queue.db.query<{ id: string }, [string]>('SELECT id FROM login WHERE type=? ORDER BY id').all(type)) yield row.id;
  }

  private put(type: string, id: string, value: unknown): void {
    this.queue.db.query('INSERT INTO login(type,id,value) VALUES(?,?,?) ON CONFLICT(type,id) DO UPDATE SET value=excluded.value')
      .run(type, id, sealWith(this.key, `${type}/${id}`, JSON.stringify(value, this.baileys.BufferJSON.replacer)));
  }

  /**
   * Waits until no other decryption has a change to these keys that could still be undone. Otherwise what is built on such
   * a key, like the next message of the same person, would be undone with it. A decryption changes these keys as its
   * last act, so it never waits for the one that waits here.
   */
  private async settled(keys: Record<string, readonly string[]>): Promise<void> {
    const own = this.step.getStore()?.id;
    for (const [type, ids] of Object.entries(keys)) {
      for (const id of ids) {
        for (let open = this.unsettled.get(`${type}/${id}`); open && open.step !== own; open = this.unsettled.get(`${type}/${id}`)) await open.settled;
      }
    }
  }

  private write(data: KeyData): void {
    const step = this.step.getStore();
    const keep = this.queue.db.query('INSERT INTO undo(step,type,id,value) SELECT ?1,?2,?3,(SELECT value FROM login WHERE type=?2 AND id=?3)');
    try {
      this.queue.tx(() => {
        for (const [type, records] of Object.entries(data)) {
          for (const [id, value] of Object.entries(records ?? {})) {
            if (step && USED_UP.has(type)) { keep.run(step.id, type, id); this.unsettled.set(`${type}/${id}`, { step: step.id, settled: step.settled }); }
            if (value === null || value === undefined) this.queue.db.query('DELETE FROM login WHERE type=? AND id=?').run(type, id);
            else this.put(type, id, value);
          }
        }
      });
    } catch (error) { this.onWriteFailed(error); }
  }

  /** Gives back the keys of every decryption whose message didn't reach the disk. */
  private rollBack(): void {
    this.queue.tx(() => {
      for (const row of this.queue.db.query<{ type: string; id: string; value: Uint8Array | null }, []>('SELECT type,id,value FROM undo ORDER BY n DESC').all()) {
        if (row.value === null) this.queue.db.query('DELETE FROM login WHERE type=? AND id=?').run(row.type, row.id);
        else this.queue.db.query('INSERT INTO login(type,id,value) VALUES(?,?,?) ON CONFLICT(type,id) DO UPDATE SET value=excluded.value').run(row.type, row.id, row.value);
      }
      this.queue.db.query('DELETE FROM undo').run();
    });
  }

  saveCreds(): void {
    try { this.put('creds', CREDS, this.creds); } catch (error) { this.onWriteFailed(error); }
  }

  /** Runs one decryption and returns its text only once `keep` has put it on disk, in one transaction with the end of its undo. */
  async decrypting(decrypt: () => Promise<Uint8Array>, keep: (plain: Uint8Array) => void): Promise<Uint8Array> {
    const { promise: settled, resolve } = Promise.withResolvers<void>();
    const step = { id: ++this.steps, settled };
    const done = () => this.queue.db.query('DELETE FROM undo WHERE step=?').run(step.id);
    const settle = () => {
      for (const [key, open] of this.unsettled) if (open.step === step.id) this.unsettled.delete(key);
      resolve();
    };
    let plain: Uint8Array;
    try { plain = await this.step.run(step, decrypt); } catch (error) {
      done();
      settle();
      throw error;
    }
    try { this.queue.tx(() => { keep(plain); done(); }); } catch (error) { this.onWriteFailed(error); }
    settle();
    return plain;
  }

  /** The login as a whole, for moving it and for comparing two of them. */
  *records(): Generator<{ type: string; id: string; value: unknown }> {
    for (const { type, id } of this.queue.db.query<{ type: string; id: string }, []>('SELECT type,id FROM login ORDER BY type,id').all()) yield { type, id, value: this.read(type, id) };
  }

  /** Replaces the login with another one, all of it or nothing. */
  replace(creds: Creds, records: Iterable<{ type: string; id: string; value: unknown }>): void {
    this.queue.tx(() => {
      this.queue.db.query('DELETE FROM login').run();
      this.queue.db.query('DELETE FROM undo').run();
      for (const { type, id, value } of records) if (type !== 'creds') this.put(type, id, value);
      this.put('creds', CREDS, creds);
    });
    for (const name of Object.keys(this.creds)) delete this.creds[name];
    Object.assign(this.creds, creds);
  }

  /** Deletes the login. What has arrived stays, so its messages still reach their pages. */
  static forget(queue: MessageQueue): void {
    queue.db.exec(SCHEMA);
    queue.tx(() => { queue.db.query('DELETE FROM login').run(); queue.db.query('DELETE FROM undo').run(); });
    queue.db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM;');
  }

  static exists(queue: MessageQueue): boolean {
    queue.db.exec(SCHEMA);
    return !!queue.db.query("SELECT 1 FROM login WHERE type='creds'").get();
  }
}

export const accountOf = (id: string): string => id.split(/[:@]/)[0]!;

/** Turns collecting on for the account that has just been linked, or whose login has just been moved here. */
export function linkedTo(queue: MessageQueue, id: string): void {
  queue.tx(() => {
    turnOn(queue, `…${accountOf(id).slice(-4)}`);
    queue.set('account', accountOf(id));
    queue.set('unreadable', null);
  });
}

/** How often WhatsApp was reached without a connection that held, and when last; on disk, so that a new process goes on counting. */
export const attempts = {
  of: (queue: MessageQueue): { n: number; last: number } => JSON.parse(queue.get('attempts') ?? '{"n":0,"last":0}') as { n: number; last: number },
  set: (queue: MessageQueue, n: number): void => queue.set('attempts', n ? JSON.stringify({ n, last: Date.now() }) : null),
};
/** The owner wants it tried again now. */
export const tryAgain = (queue: MessageQueue): void => attempts.set(queue, 0);
