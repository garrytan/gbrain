/**
 * Runs the chat apps' collectors for `gbrain serve --http` and saves what they receive. Each collector is a process of
 * its own (child.ts); this one starts it, starts it again when it stops, and holds the links being made. A second server
 * for the same app does nothing until the first has gone. An app's messages belong to one brain, whose name is in their
 * own file (`MESSAGES_BRAIN_KEY`), so that it also comes along in a backup; a server with another brain never touches them.
 */
import type { Database } from 'bun:sqlite';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gbrainPath } from '../config.ts';
import type { CollectorSettings, CollectorStore } from '../connectors/saving.ts';
import { credentialId, type GrantVault } from '../creds/vault.ts';
import { CHAT_LOGIN_PROVIDER } from '../creds/redact.ts';
import { bunSpawn } from '../spawn.ts';
import { noteStart } from './gap.ts';
import type { CollectorMessage, CollectorStart } from './child.ts';
import { ALREADY_RUNNING, ENDED } from './child.ts';
import { splitJsonLines } from './json-lines.ts';
import type { PairingMethod, PairingProblem, PairingStatus } from './pairing.ts';
import { connectionsHere, holdLock, messagesDir, openQueue, SERVER_WAITS_MS, whenFree, type MessageQueue } from './queue.ts';
import { saveOptionsOf, saveWaiting, type Saved } from './save.ts';
import { accountIn, claimQueue, messageAppName, messageSource, type SourcesMade } from './source.ts';
import { finishRun, isLinked, isOn, messageConnection, startLinking, startRun, turnOff, type MessageConnection } from './status.ts';
import { appOf, isConnection, MESSAGES_BRAIN_KEY, type Connection, type MessageApp } from './types.ts';
import { tryAgain, WhatsAppLogin } from './whatsapp/login.ts';

export interface Pairing {
  id: string;
  app: MessageApp;
  /** The app, or `<app>:<name>` for another number. */
  connection: Connection;
  method: PairingMethod;
  status: PairingStatus;
  code: string | null;
  code_expires_at: string | null;
  problem: PairingProblem | null;
}

/** The apps whose collector is a process here. */
const COLLECTED: readonly MessageApp[] = ['whatsapp'];
export const isCollected = (connection: Connection): boolean => COLLECTED.includes(appOf(connection));

const TIMES = {
  /** Between two saves; a page's Git repository gets one commit per chat and save. */
  save: 5 * 60_000,
  /** Before the first save after a start. */
  first: 10_000,
  /** Before each new start of a collector that stopped; the last one stays. */
  restarts: [1000, 5000, 15_000, 30_000, 60_000, 5 * 60_000] as readonly number[],
  /** A collector that ran this long had started, so its next stop counts as the first. */
  steady: 2 * 60_000,
  unlink: 25_000,
  /** Inside the 3 seconds a server gets to stop; a collector that is killed loses nothing. */
  stop: 2000,
  /** Before looking again whether the other server has gone. */
  takeOver: 60_000,
  /** How long past its last promise a collector may stay silent. */
  silent: 5 * 60_000,
  /** Between two tries to read what an app that is no longer linked left unread. */
  reread: 60 * 60_000,
  /** An account whose last report the brain got longer ago than this is collected nowhere. */
  elsewhere: 15 * 60_000,
};
/** After this many failed starts in a row the owner sees it. */
const SHOWN_AFTER = 5;

type LoginVault = Pick<GrantVault, 'get' | 'commitGrant' | 'delete'>;
const keyId = (connection: Connection): string => credentialId(CHAT_LOGIN_PROVIDER, `${appOf(connection)}.${connection.split(':')[1] ?? 'default'}`);

class LoginKeyGone extends Error {}

/** The key of a saved login. A key that can't be opened is an error, never a reason for a new one. */
export async function loginKey(vault: Pick<LoginVault, 'get' | 'commitGrant'>, connection: Connection, create = false): Promise<string> {
  const id = keyId(connection);
  const saved = (await vault.get(id))?.secret.token;
  if (saved) return saved;
  if (!create) throw new LoginKeyGone('The key of the saved login is gone, so the login can’t be opened any more.');
  const token = randomBytes(32).toString('base64');
  const account = id.slice(id.indexOf(':') + 1);
  await vault.commitGrant({ expectedGeneration: null, entry: { id, provider: CHAT_LOGIN_PROVIDER, kind: 'api_key', client_ref: 'byo', secret: { token }, meta: { account, connected_at: new Date().toISOString(), saved_as: 'gbrain' } } });
  return token;
}

export interface CollectorsOptions {
  root?: string;
  vault: LoginVault;
  store: CollectorStore;
  /** What the owner chose for an app, asked for at every save so that a change counts at once. */
  settings(app: MessageApp): Promise<CollectorSettings>;
  /** The brain the pages go into, asked for its name each time. `host`: this machine's main brain, which takes messages that belong to none yet. */
  brain: { id(): Promise<string>; host: boolean; sources: SourcesMade };
  log(line: string): void;
  /** Tests only. */
  command?: { cmd: string[]; env: Record<string, string> };
  times?: Partial<typeof TIMES>;
}

interface Running {
  send(message: 'stop' | 'unlink'): void;
  kill(): void;
  exited: Promise<number>;
  startedAt: number;
  pairing: Pairing | null;
  told: boolean;
  lastError: string | null;
  /** It only reads what the app left when its link ended. */
  leftover: boolean;
  /** The file it was started on. */
  queue: MessageQueue;
}

export class PairingRefused extends Error {}
/** The app's messages are another server's work: another brain's, or this brain's while another server holds them. */
class NotOurs extends PairingRefused {}

/** All that a process with an outside chat client gets of the server's settings: no database address, no model keys. */
export function clientEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'HTTPS_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS']) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  return env;
}

function collectorCommand(): { cmd: string[]; env: Record<string, string> } {
  const env = clientEnv();
  const script = join(import.meta.dir, 'child.ts');
  return import.meta.dir.startsWith('/$bunfs') || !existsSync(script)
    ? { cmd: [process.execPath], env: { ...env, GBRAIN_INTERNAL_MESSAGE_COLLECTOR: '1' } }
    : { cmd: [process.execPath, script], env };
}

const within = <T>(ms: number, work: Promise<T>): Promise<T | null> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([work, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); })]).finally(() => clearTimeout(timer));
};

const NOTHING_HERE: Omit<MessageConnection, 'id' | 'app'> = { state: 'off', account_label: null, last_message_at: null, last_ok_at: null, report_good_until: null, off_since: null, unsaved_messages: 0, held_groups: 0, kept_back: null, possible_gap: null, problem: null };
const textOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** An account of this brain whose collector isn't on this machine. */
interface Away { connection: Connection; label: string | null; lastReport: number; noticed: string }

export class MessageCollectors {
  private readonly root: string;
  private readonly times: typeof TIMES;
  private readonly queues = new Map<Connection, { queue: MessageQueue; file: string }>();
  private readonly running = new Map<Connection, Running>();
  private readonly pairings = new Map<Connection, Pairing>();
  private readonly failures = new Map<Connection, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Turning off, linking and starting one connection never overlap. */
  private readonly turns = new Map<Connection, Promise<unknown>>();
  /** `ready`: whose queue it is has been noted. */
  private readonly locks = new Map<Connection, { lock: Database; ready: Promise<void>; over: AbortController }>();
  private saving: Promise<void> | null = null;
  /** Since when we know that the messages of a connection belong to another brain. */
  private readonly foreignSince = new Map<Connection, string>();
  /** By the ID of their source. */
  private away = new Map<string, Away>();
  /** A connection waits for another server, so the next look comes sooner. */
  private waiting = false;
  private readonly reread = new Map<Connection, number>();
  private readonly stopping = new AbortController();

  constructor(private readonly options: CollectorsOptions) {
    this.root = options.root ?? gbrainPath('messages');
    this.times = { ...TIMES, ...options.times };
  }

  /** Starts every connection that is on. */
  start(): void {
    this.behind(this.tend());
    this.later('save', Math.min(this.times.first, this.times.save), () => this.saveLoop());
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    for (const timer of this.timers.values()) clearTimeout(timer);
    // What a save doesn't finish now it sends again after the next start, under the same ID.
    await Promise.all([...[...this.running.values()].map(run => this.end(run, 'stop', this.times.stop)), this.saving && within(this.times.stop, this.saving)]);
    for (const { queue } of this.queues.values()) queue.close();
    this.queues.clear();
    for (const { lock, over } of this.locks.values()) { over.abort(); lock.close(); }
    this.locks.clear();
  }

  /** Work nobody waits for: what goes wrong in it is in the log and never ends the server. */
  private behind(work: Promise<unknown>): void {
    void work.catch(error => { if (!this.stopping.signal.aborted) this.options.log(`[messages] ${textOf(error)}`); });
  }

  private here(): Connection[] {
    return [...new Set(COLLECTED.flatMap(app => [app, ...connectionsHere(app, this.root)]))];
  }

  async list(): Promise<MessageConnection[]> {
    const rows = [];
    for (const connection of this.here()) {
      const named = connection !== appOf(connection);
      const account = this.queue(connection)?.get('account');
      const away = account ? undefined : this.awayAt(connection);
      if (away) rows.push(this.awayRow(away));
      else if (!named || account || this.pairings.has(connection)) rows.push(await this.connection(connection));
    }
    for (const away of this.away.values()) if (this.lost(away) && !rows.some(row => row.id === away.connection)) rows.push(this.awayRow(away));
    return rows;
  }

  async connection(connection: Connection): Promise<MessageConnection> {
    const { queue, foreign } = await this.look(connection);
    if (queue && !foreign) return messageConnection(queue);
    return { ...NOTHING_HERE, id: connection, app: appOf(connection), ...(foreign === null ? {} : { state: 'needs_you', report_good_until: new Date(Date.now() + 60_000).toISOString(),
      problem: { code: 'other_brain', message: foreign, since: this.foreignSince.get(connection)! } }) };
  }

  private lost({ lastReport }: Away): boolean { return lastReport < Date.now() - this.times.elsewhere; }
  private awayAt(connection: Connection): Away | undefined { return [...this.away.values()].find(away => away.connection === connection && this.lost(away)); }
  private awayRow({ connection, label, lastReport, noticed }: Away): MessageConnection {
    const name = messageAppName(appOf(connection));
    return { ...NOTHING_HERE, id: connection, app: appOf(connection), state: 'needs_you', account_label: label, last_ok_at: lastReport ? new Date(lastReport).toISOString() : null, report_good_until: new Date(Date.now() + 60_000).toISOString(),
      problem: { code: 'not_linked_here', message: `GBrain no longer collects these ${name} messages: the link isn’t on this machine any more. Link the phone again, or turn ${name} off.`, since: noticed } };
  }

  /** False only when the key is gone for good; one that can't be read right now is an error. */
  private async opens(connection: Connection): Promise<boolean> {
    try { return !!await loginKey(this.options.vault, connection); } catch (error) { if (error instanceof LoginKeyGone) return false; throw error; }
  }

  pairing(connection: Connection): Pairing | null { return this.pairings.get(connection) ?? null; }

  /** Starts a link and ends an open one. */
  startPairing(connection: Connection, pair: NonNullable<CollectorStart['pair']>): Promise<Pairing> {
    return this.turn(connection, async () => {
      const queue = (await this.ours(connection, true))!;
      if (isLinked(queue) && WhatsAppLogin.exists(queue) && await this.opens(connection)) throw new PairingRefused('It is linked already. Turn it off first to link another phone.');
      const before = this.running.get(connection);
      if (before) await this.end(before, 'stop', this.times.stop);
      await whenFree(() => { startLinking(queue); WhatsAppLogin.forget(queue); });
      const pairing: Pairing = { id: randomUUID(), app: appOf(connection), connection, method: pair.method, status: 'preparing', code: null, code_expires_at: null, problem: null };
      const key = await loginKey(this.options.vault, connection, true);
      this.pairings.set(connection, pairing);
      this.launch(connection, queue, key, pairing, pair);
      return pairing;
    });
  }

  cancelPairing(connection: Connection, id: string): Promise<void> {
    return this.turn(connection, async () => {
      const pairing = this.pairings.get(connection);
      if (pairing?.id !== id || pairing.status === 'connected') return;
      this.pairings.delete(connection);
      const run = this.running.get(connection);
      if (run?.pairing === pairing) await this.end(run, 'stop', this.times.stop);
    });
  }

  /** Starts the collector of a linked app again at once, also one that had stopped trying; false when it isn't linked. */
  retry(connection: Connection): Promise<boolean> {
    return this.turn(connection, async () => {
      const queue = await this.ours(connection);
      if (!queue || !isLinked(queue) || !WhatsAppLogin.exists(queue)) return false;
      const run = this.running.get(connection);
      if (run) await this.end(run, 'stop', this.times.stop);
      clearTimeout(this.timers.get(`restart:${connection}`));
      this.timers.delete(`restart:${connection}`);
      await whenFree(() => tryAgain(queue));
      await this.resume(connection);
      return true;
    });
  }

  /**
   * Turns a connection off: no message is collected from here on, the link is ended and its login deleted. What has
   * arrived is on disk and still goes to its pages. Returns whether the app was told that the link has ended.
   */
  off(connection: Connection): Promise<boolean> {
    return this.turn(connection, async () => {
      const queue = await this.ours(connection);
      if (!queue?.get('account')) await this.forgetAway(connection);
      if (!queue) return false;
      if (isOn(queue)) await whenFree(() => turnOff(queue));
      this.pairings.delete(connection);
      return this.unlink(connection, queue);
    });
  }

  private async forgetAway(connection: Connection): Promise<void> {
    for (const source of await this.options.store.sources(appOf(connection))) {
      if (source.settings.connection !== connection || source.settings.off) continue;
      await this.options.store.configure(source, { ...source.settings, off: true });
      this.away.delete(source.id);
    }
  }

  /** Saves what waits; also asked for when a test wants it now. */
  save(): Promise<void> {
    this.saving ??= this.saveAll().finally(() => { this.saving = null; });
    return this.saving;
  }

  private async saveAll(): Promise<void> {
    for (const connection of this.here()) {
      const queue = await this.oursOrLater(connection);
      const account = queue?.get('account');
      if (!queue || !account) continue;
      let stopped: string | null = null;
      try {
        stopped = await this.saveOne(queue, account);
        await queue.forgetSaved();
      } catch (error) { stopped = textOf(error); }
      if (this.stopping.signal.aborted) return;
      if (stopped) this.options.log(`[messages] saving ${connection} failed: ${stopped}`);
      await whenFree(() => queue.saveStopped(stopped)).catch(error => this.options.log(`[messages] ${connection}: ${textOf(error)}`));
    }
    await this.lookAway();
  }

  /** Runs also when nothing waits, so that the brain knows when the collector last reported (gap.ts). */
  private async saveOne(queue: MessageQueue, account: string): Promise<string | null> {
    const { store } = this.options;
    const held = this.locks.get(queue.connection);
    if (!held) return null;
    const { signal } = held.over;
    const source = await messageSource(store, queue, account, { name: queue.get('brain')!, sources: this.options.brain.sources, signal }, await this.options.settings(queue.app));
    const { stopped } = await store.withAccount(source, async run => { await saveWaiting(queue, run, saveOptionsOf(source.settings)); }, { signal: AbortSignal.any([this.stopping.signal, signal]) });
    return stopped && !['busy', 'cancelled'].includes(stopped.reason) ? stopped.message : null;
  }

  /** Finds the accounts this brain has and this machine doesn't: another one collects them, or this one lost its files. */
  private async lookAway(): Promise<void> {
    const found = new Map<string, Away>();
    try {
      for (const app of COLLECTED) {
        const mine = new Set(connectionsHere(app, this.root).map(connection => this.queue(connection)?.get('account')).filter(account => !!account).map(account => accountIn(app, account!).id));
        for (const source of await this.options.store.sources(app)) {
          const { connection, off } = source.settings;
          if (off || mine.has(source.account.id) || !isConnection(connection)) continue;
          let lastReport = Date.now();
          await this.options.store.withAccount(source, async run => { lastReport = run.position<Saved>()?.report ?? 0; }, { signal: this.stopping.signal });
          found.set(source.id, { connection, label: source.account.label ?? null, lastReport, noticed: this.away.get(source.id)?.noticed ?? new Date().toISOString() });
        }
      }
      this.away = found;
    } catch (error) { if (!this.stopping.signal.aborted) this.options.log(`[messages] ${textOf(error)}`); }
  }

  private async saveLoop(): Promise<void> {
    try {
      await this.tend();
      this.behind(this.save());
    } finally { this.later('save', this.waiting ? Math.min(this.times.takeOver, this.times.save) : this.times.save, () => this.saveLoop()); }
  }

  /** Brings every connection to where it belongs, also one that was turned on from outside this process, by moving a login here. */
  private async tend(): Promise<void> {
    this.waiting = false;
    for (const connection of this.here()) {
      const queue = await this.oursOrLater(connection);
      if (!queue) continue;
      this.endSilent(connection, queue);
      if (!this.running.has(connection) && !this.timers.has(`restart:${connection}`)) this.behind(this.turn(connection, () => this.resume(connection)));
    }
  }

  /** A collector that is still there but has long stopped reporting is ended, so that it starts again. */
  private endSilent(connection: Connection, queue: MessageQueue): void {
    const run = this.running.get(connection);
    if (!run || (!run.leftover && !isOn(queue))) return;
    // The report from before a new link says nothing about the one that makes it.
    const linking = run.pairing !== null && run.pairing.status !== 'connected';
    const goodUntil = run.leftover || linking ? 0 : Number(queue.get('good_until') ?? queue.get('on_since') ?? 0);
    // One that only reads what is left reports nothing, and the phone's older history takes its time.
    if (Date.now() - Math.max(goodUntil, run.startedAt) < (run.leftover ? Math.max(this.times.silent, this.times.reread) : this.times.silent)) return;
    run.lastError = 'It had stopped reporting.';
    run.kill();
  }

  /**
   * A connection's queue, and why it isn't this brain's. The name is in the same file as the messages, and both it and the
   * brain's own name are read each time: a folder can be put back and `messages.brain` can be set while the server runs.
   * A name that can't be read is an error, never the one from before.
   */
  private async look(connection: Connection, create = false): Promise<{ queue: MessageQueue | null; foreign: string | null }> {
    // Asking gives the brain its name, so it isn't asked about an app nobody has linked.
    if (!create && !this.replaced(connection) && !this.queue(connection)) return { queue: null, foreign: null };
    let brain = await this.options.brain.id();
    while (this.replaced(connection)) {
      await this.letGo(connection);
      this.queues.get(connection)?.queue.close();
      this.queues.delete(connection);
      brain = await this.options.brain.id();
    }
    if (this.stopping.signal.aborted) throw new NotOurs('The server is stopping.');
    const fresh = create && !this.queue(connection);
    const queue = this.queue(connection, create);
    if (!queue) return { queue, foreign: null };
    const owner = queue.get('brain') ?? (fresh || this.options.brain.host ? await whenFree(() => queue.tx(() => {
      if (!queue.get('brain')) queue.set('brain', brain);
      return queue.get('brain');
    })) : null);
    if (owner === brain) {
      this.foreignSince.delete(connection);
      return { queue, foreign: null };
    }
    if (!this.foreignSince.has(connection)) {
      this.foreignSince.set(connection, new Date().toISOString());
      // Only here, where the machine's owner reads it: with that name anyone who may write to this brain could take the messages.
      if (owner) this.options.log(`[messages] ${connection} belongs to another brain. To save its messages in this one from now on: gbrain config set ${MESSAGES_BRAIN_KEY} ${owner}. Only this brain’s owner can read them, until he shares their source. Older ones aren’t put on its pages; they stay on this machine, and docs/guides/message-apps.md says how to add them.`);
    }
    return { queue, foreign: owner ? 'The messages of this app on this machine belong to another gbrain brain, so this one leaves them alone. The log of this server names the command that brings them here.'
      : 'The messages of this app on this machine are its main brain’s, so this one leaves them alone.' };
  }

  /** The queue for work on it; null when the connection was never used here. Throws `NotOurs` when another server does that work. */
  private async ours(connection: Connection, create = false): Promise<MessageQueue | null> {
    const { queue, foreign } = await this.look(connection, create);
    if (!queue) return null;
    if (foreign) {
      await this.letGo(connection);
      throw new NotOurs(foreign);
    }
    let held = this.locks.get(connection);
    if (!held) {
      const lock = holdLock(messagesDir(connection, this.root), 'server');
      if (!lock) throw new NotOurs('Another gbrain server on this machine runs the chat apps. Use that one, or stop it.');
      const over = new AbortController();
      held = { lock, over, ready: whenFree(() => { over.signal.throwIfAborted(); noteStart(queue); }).then(() => claimQueue(queue, this.options.brain.sources, over.signal)) };
      this.locks.set(connection, held);
    }
    try { await held.ready; } catch (error) {
      if (this.locks.get(connection) === held) await this.letGo(connection);
      throw error;
    }
    if (held.over.signal.aborted) throw new NotOurs('This server gave the messages of this app away meanwhile.');
    return queue;
  }

  /** `ours`, for work that comes again by itself. */
  private async oursOrLater(connection: Connection): Promise<MessageQueue | null> {
    try { return await this.ours(connection); } catch (error) {
      this.waiting = true;
      if (!(error instanceof NotOurs)) this.options.log(`[messages] ${connection} waits: ${textOf(error)}`);
      return null;
    }
  }

  private queue(connection: Connection, create = false): MessageQueue | null {
    const open = this.queues.get(connection);
    if (open) return open.queue;
    if (!create && !this.file(connection)) return null;
    const queue = openQueue(connection, this.root, SERVER_WAITS_MS);
    this.queues.set(connection, { queue, file: this.file(connection)! });
    return queue;
  }

  /** Which file is at the queue's path now. */
  private file(connection: Connection): string | null {
    const found = statSync(join(messagesDir(connection, this.root), 'queue.sqlite'), { bigint: true, throwIfNoEntry: false });
    return found ? `${found.dev}:${found.ino}` : null;
  }

  /** The folder was put back or taken away while the queue was open here, so what is open is no longer the connection's file. */
  private replaced(connection: Connection): boolean {
    const open = this.queues.get(connection);
    return open !== undefined && open.file !== this.file(connection);
  }

  /** Ends all work on a connection, so that whoever its messages belong to can go on. */
  private async letGo(connection: Connection): Promise<void> {
    const run = this.running.get(connection);
    if (run) await this.end(run, 'stop', this.times.stop);
    const held = this.locks.get(connection);
    held?.over.abort();
    held?.lock.close();
    this.locks.delete(connection);
  }

  private turn<T>(connection: Connection, work: () => Promise<T>): Promise<T> {
    const next = (this.turns.get(connection) ?? Promise.resolve()).then(work, work);
    this.turns.set(connection, next.catch(() => {}));
    return next;
  }

  private later(name: string, ms: number, work: () => Promise<void>): void {
    clearTimeout(this.timers.get(name));
    if (this.stopping.signal.aborted) return;
    const timer = setTimeout(() => this.behind(work()), ms);
    timer.unref?.();
    this.timers.set(name, timer);
  }

  /** Brings a connection to where it belongs after a start of the server or the end of its collector. */
  private async resume(connection: Connection): Promise<void> {
    const queue = await this.oursOrLater(connection);
    if (!queue || this.running.has(connection)) return;
    if (!WhatsAppLogin.exists(queue)) {
      if (!queue.arrivalCount() || Date.now() < (this.reread.get(connection) ?? 0)) return;
      this.reread.set(connection, Date.now() + this.times.reread);
      this.launch(connection, queue, null, null);
      return;
    }
    // Turned off, or a link that never finished, and the server stopped before the login was gone.
    if (!isLinked(queue)) { await this.unlink(connection, queue); return; }
    try { this.launch(connection, queue, await loginKey(this.options.vault, connection), null); } catch (error) {
      if (!(error instanceof LoginKeyGone)) { await this.again(connection, queue, textOf(error)); return; }
      const message = `${error.message} Link the phone again.`;
      if (messageConnection(queue).problem?.code !== 'login_outdated') this.options.log(`[messages] ${connection} collects nothing any more: ${message}`);
      await whenFree(() => finishRun(queue, startRun(queue), { ok: false, code: 'login_outdated', message }, this.times.save + 2 * 60_000));
    }
  }

  private async unlink(connection: Connection, queue: MessageQueue): Promise<boolean> {
    let told = false;
    if (WhatsAppLogin.exists(queue)) {
      try {
        const run = this.running.get(connection) ?? this.launch(connection, queue, await loginKey(this.options.vault, connection), null);
        await this.end(run, 'unlink', this.times.unlink);
        told = run.told;
      } catch (error) { this.options.log(`[messages] ${connection} could not be told that its link has ended: ${textOf(error)}`); }
    }
    const left = this.running.get(connection);
    if (left) await this.end(left, 'stop', this.times.stop);
    await whenFree(() => WhatsAppLogin.forget(queue));
    await this.options.vault.delete(keyId(connection));
    return told;
  }

  /** Without a key the collector only reads what the app left when its link ended. */
  private launch(connection: Connection, queue: MessageQueue, key: string | null, pairing: Pairing | null, pair?: CollectorStart['pair']): Running {
    const { cmd, env } = this.options.command ?? collectorCommand();
    const others = this.here().filter(other => other !== connection && appOf(other) === appOf(connection)).map(other => this.queue(other)).filter(other => other && isOn(other)).map(other => other!.get('account')).filter(account => account !== null);
    const child = bunSpawn(cmd, { env, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
    const write = (value: unknown) => { try { child.stdin.write(`${JSON.stringify(value)}\n`); void child.stdin.flush(); } catch { /* it has ended; `exited` says so */ } };
    write({ connection, root: this.root, brain: queue.get('brain')!, key, others, ...(pair ? { pair } : {}) } satisfies CollectorStart);
    const run: Running = { send: write, kill: () => child.kill('SIGKILL'), exited: Promise.resolve(0), startedAt: Date.now(), pairing, told: false, lastError: null, leftover: key === null, queue };
    this.running.set(connection, run);
    const reading = (async () => { for await (const line of splitJsonLines(child.stdout)) this.heard(run, JSON.parse(line) as CollectorMessage); })()
      .catch(error => this.options.log(`[messages] the ${connection} collector said something unreadable: ${textOf(error)}`));
    run.exited = child.exited.then(async code => {
      await reading;
      this.running.delete(connection);
      this.behind(this.ended(connection, run, code));
      return code;
    });
    return run;
  }

  private heard(run: Running, message: CollectorMessage): void {
    const { pairing } = run;
    switch (message.type) {
      case 'code': if (pairing) Object.assign(pairing, { status: 'waiting', code: message.code, code_expires_at: message.expires_at }); return;
      case 'finishing': if (pairing) Object.assign(pairing, { status: 'finishing', code: null, code_expires_at: null }); return;
      case 'connected': if (pairing) Object.assign(pairing, { status: 'connected', code: null, code_expires_at: null }); return;
      case 'ended': if (pairing) Object.assign(pairing, { status: message.problem ? 'failed' : 'expired', code: null, code_expires_at: null, problem: message.problem }); return;
      case 'unlinked': run.told = message.told; return;
      case 'failed': run.lastError = message.message;
    }
  }

  private async ended(connection: Connection, run: Running, code: number): Promise<void> {
    const { pairing, queue } = run;
    if (run.leftover) {
      if (code !== ENDED && !this.stopping.signal.aborted) this.options.log(`[messages] what ${connection} left unread could not be read: ${run.lastError ?? `it ended with code ${code}`}`);
      return;
    }
    if (this.stopping.signal.aborted) return;
    const linked = isLinked(queue);
    if (pairing && !['connected', 'failed', 'expired'].includes(pairing.status)) {
      Object.assign(pairing, { status: linked ? 'connected' : 'failed', code: null, code_expires_at: null,
        problem: linked ? null : { code: 'not_started', message: run.lastError ?? 'The link could not be started.' } });
    }
    if (!isOn(queue)) return;
    if (code === ENDED) {
      const { problem } = messageConnection(queue);
      if (linked && !WhatsAppLogin.exists(queue) && problem) this.options.log(`[messages] ${connection} collects nothing any more: ${problem.message} Link the phone again.`);
      return;
    }
    if (Date.now() - run.startedAt >= this.times.steady) this.failures.delete(connection);
    await this.again(connection, queue, code === ALREADY_RUNNING ? 'Another collector is still running.' : run.lastError ?? `It ended with code ${code}.`);
  }

  private async again(connection: Connection, queue: MessageQueue, reason: string): Promise<void> {
    const failures = (this.failures.get(connection) ?? 0) + 1;
    this.failures.set(connection, failures);
    const wait = this.times.restarts[Math.min(failures, this.times.restarts.length) - 1]!;
    this.options.log(`[messages] the ${connection} collector stopped (${failures}): ${reason} It starts again in ${Math.round(wait / 1000)} s.`);
    // First the next start, so that a file nobody can write to right now doesn't end the collecting.
    this.later(`restart:${connection}`, wait, async () => { this.timers.delete(`restart:${connection}`); await this.turn(connection, () => this.resume(connection)); });
    if (failures >= SHOWN_AFTER) await whenFree(() => finishRun(queue, startRun(queue), { ok: false, code: 'restart_failed', message: `The collector stopped ${failures} times. ${reason}` }, wait + 2 * 60_000));
  }

  private async end(run: Running, how: 'stop' | 'unlink', ms: number): Promise<void> {
    run.send(how);
    if (await within(ms, run.exited) === null) { run.kill(); await run.exited; }
  }
}
