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
import type { CredentialVault } from '../creds/vault.ts';
import { bunSpawn } from '../spawn.ts';
import { compareReports, noteStart } from './gap.ts';
import type { CollectorMessage, CollectorStart } from './child.ts';
import { ALREADY_RUNNING, ENDED } from './child.ts';
import { splitJsonLines } from './json-lines.ts';
import type { PairingMethod, PairingProblem, PairingStatus } from './pairing.ts';
import { holdLock, messagesDir, openQueue, type MessageQueue } from './queue.ts';
import type { PageWriter } from './save.ts';
import { saveWaiting } from './save.ts';
import { finishRun, isLinked, isOn, messageConnection, startLinking, startRun, turnOff, UNTIL_LINKED, type MessageConnection } from './status.ts';
import { MESSAGE_APPS, MESSAGES_BRAIN_KEY, type MessageApp } from './types.ts';
import { SignalLogin } from './signal/collector.ts';
import { signalRunsHere } from './signal/program.ts';
import { WhatsAppLogin } from './whatsapp/login.ts';

export interface Pairing {
  id: string;
  app: MessageApp;
  method: PairingMethod;
  status: PairingStatus;
  code: string | null;
  code_expires_at: string | null;
  problem: PairingProblem | null;
}

/** The apps whose collector is a process here. */
type Collected = CollectorStart['app'];
const COLLECTED: readonly Collected[] = signalRunsHere() ? ['whatsapp', 'signal'] : ['whatsapp'];
export const isCollected = (app: MessageApp): app is Collected => (COLLECTED as readonly MessageApp[]).includes(app);

/** Each app's login on this machine. `left`: something that arrived is still to be read. `key`: it is encrypted with a key of ours. */
const LOGINS: Readonly<Record<Collected, { exists(queue: MessageQueue): boolean; left(queue: MessageQueue): boolean; forget(queue: MessageQueue): void; key: boolean }>> = {
  whatsapp: { exists: queue => WhatsAppLogin.exists(queue), left: queue => queue.arrivalCount() > 0, forget: queue => WhatsAppLogin.forget(queue), key: true },
  signal: { ...SignalLogin, key: false },
};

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
};
/** After this many failed starts in a row the owner sees it. */
const SHOWN_AFTER = 5;

const keyId = (app: Collected): string => `${app}:collector-key`;

/** The key of an app's login. A key that can't be opened is an error, never a reason for a new one. */
export async function loginKey(vault: Pick<CredentialVault, 'get' | 'put'>, app: Collected, create = false): Promise<string> {
  const saved = (await vault.get(keyId(app)))?.secret.token;
  if (saved) return saved;
  if (!create) throw new Error('The key of the saved login is missing.');
  const token = randomBytes(32).toString('base64');
  await vault.put({ id: keyId(app), provider: app, kind: 'api_key', client_ref: 'byo', secret: { token }, meta: { connected_at: new Date().toISOString() } });
  return token;
}

export interface CollectorsOptions {
  root?: string;
  vault: Pick<CredentialVault, 'get' | 'put' | 'delete'>;
  /** The pages of an app, asked for at every save so that a changed setting counts at once. */
  writer(app: MessageApp): Promise<{ writer: PageWriter; timezone: string; allGroups?: boolean }>;
  /** The brain the pages go into, asked for its name each time. `host`: this machine's main brain, which takes messages that belong to none yet. */
  brain: { id(): Promise<string>; host: boolean };
  /** The time of an app's last good report, kept in the brain's database. */
  reports: { get(app: MessageApp): Promise<number | null>; set(app: MessageApp, at: number): Promise<void> };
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

export class MessageCollectors {
  private readonly root: string;
  private readonly times: typeof TIMES;
  private readonly queues = new Map<MessageApp, { queue: MessageQueue; file: string }>();
  private readonly running = new Map<Collected, Running>();
  private readonly pairings = new Map<Collected, Pairing>();
  private readonly failures = new Map<Collected, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Turning off, linking and starting one app never overlap. */
  private readonly turns = new Map<Collected, Promise<unknown>>();
  private readonly locks = new Map<MessageApp, Database>();
  private saving: Promise<void> | null = null;
  /** Since when we know that an app's messages belong to another brain. */
  private readonly foreignSince = new Map<MessageApp, string>();
  /** An app waits for another server, so the next look comes sooner. */
  private waiting = false;
  private readonly reread = new Map<Collected, number>();
  private readonly stopping = new AbortController();

  constructor(private readonly options: CollectorsOptions) {
    this.root = options.root ?? gbrainPath('messages');
    this.times = { ...TIMES, ...options.times };
  }

  /** Starts every app that is on. */
  start(): void {
    void this.tend();
    this.later('save', Math.min(this.times.first, this.times.save), () => void this.saveLoop());
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    for (const timer of this.timers.values()) clearTimeout(timer);
    await Promise.all([...this.running.values()].map(run => this.end(run, 'stop', this.times.stop)));
    await this.saving;
    for (const { queue } of this.queues.values()) queue.close();
    this.queues.clear();
    for (const lock of this.locks.values()) lock.close();
    this.locks.clear();
  }

  list(): Promise<MessageConnection[]> {
    return Promise.all(COLLECTED.map(app => this.connection(app)));
  }

  async connection(app: MessageApp): Promise<MessageConnection> {
    const { queue, foreign } = await this.look(app);
    if (queue && !foreign) return messageConnection(queue);
    return { app, state: foreign ? 'needs_you' : 'off', account_label: null, last_message_at: null, last_ok_at: null, report_good_until: foreign ? new Date(Date.now() + 60_000).toISOString() : null, off_since: null, unsaved_messages: 0, held_groups: 0, possible_gap: null,
      problem: foreign === null ? null : { code: 'other_brain', message: foreign, since: this.foreignSince.get(app)! } };
  }

  pairing(app: Collected): Pairing | null { return this.pairings.get(app) ?? null; }

  /** Starts a link and ends an open one. */
  startPairing(app: Collected, pair: NonNullable<CollectorStart['pair']>): Promise<Pairing> {
    return this.turn(app, async () => {
      const queue = (await this.ours(app, true))!;
      if (isLinked(queue) && LOGINS[app].exists(queue)) throw new PairingRefused('It is linked already. Turn it off first to link another phone.');
      const before = this.running.get(app);
      if (before) await this.end(before, 'stop', this.times.stop);
      startLinking(queue);
      LOGINS[app].forget(queue);
      const pairing: Pairing = { id: randomUUID(), app, method: pair.method, status: 'preparing', code: null, code_expires_at: null, problem: null };
      const key = await this.key(app, true);
      this.pairings.set(app, pairing);
      this.launch(app, queue, key, pairing, { pair });
      return pairing;
    });
  }

  cancelPairing(app: Collected, id: string): Promise<void> {
    return this.turn(app, async () => {
      const pairing = this.pairings.get(app);
      if (pairing?.id !== id || pairing.status === 'connected') return;
      this.pairings.delete(app);
      const run = this.running.get(app);
      if (run?.pairing === pairing) await this.end(run, 'stop', this.times.stop);
    });
  }

  /**
   * Turns an app off: no message is collected from here on, the link is ended and its login deleted. What has arrived
   * is on disk and still goes to its pages. Returns whether the app was told that the link has ended.
   */
  off(app: Collected): Promise<boolean> {
    return this.turn(app, async () => {
      const queue = await this.ours(app);
      if (!queue) return false;
      if (isOn(queue)) turnOff(queue);
      this.pairings.delete(app);
      return this.unlink(app, queue);
    });
  }

  /** Saves what waits; also asked for when the server stops or a test wants it now. */
  save(): Promise<void> {
    this.saving ??= this.saveAll().finally(() => { this.saving = null; });
    return this.saving;
  }

  private async saveAll(): Promise<void> {
    for (const app of MESSAGE_APPS) {
      const queue = await this.oursOrLater(app);
      if (!queue) continue;
      try {
        const reported = compareReports(queue, await this.options.reports.get(app));
        if (reported !== null) await this.options.reports.set(app, reported);
      } catch (error) { this.options.log(`[messages] the report time of ${app} could not be kept: ${error instanceof Error ? error.message : String(error)}`); }
      try {
        if (queue.unsavedCount() + queue.heldCount() > 0) {
          const { writer, ...options } = await this.options.writer(app);
          await saveWaiting(queue, writer, { ...options, signal: this.stopping.signal });
        }
        queue.saveStopped(null);
        queue.forgetSaved();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.options.log(`[messages] saving ${app} failed: ${message}`);
        queue.saveStopped(message);
      }
    }
  }

  private async saveLoop(): Promise<void> {
    await this.tend();
    void this.save();
    this.later('save', this.waiting ? Math.min(this.times.takeOver, this.times.save) : this.times.save, () => void this.saveLoop());
  }

  /** Brings every app to where it belongs, also one that was turned on from outside this process, by moving a login here. */
  private async tend(): Promise<void> {
    this.waiting = false;
    for (const app of COLLECTED) {
      const queue = await this.oursOrLater(app);
      if (!queue) continue;
      this.endSilent(app, queue);
      if (!this.running.has(app) && !this.timers.has(`restart:${app}`)) void this.turn(app, () => this.resume(app));
    }
  }

  /** A collector that is still there but has long stopped reporting is ended, so that it starts again. */
  private endSilent(app: Collected, queue: MessageQueue): void {
    const run = this.running.get(app);
    if (!run || (!run.leftover && !isOn(queue))) return;
    // The report from before a new link says nothing about the one that makes it.
    const linking = run.pairing !== null && run.pairing.status !== 'connected';
    const goodUntil = run.leftover || linking ? 0 : Number(queue.get('good_until') ?? queue.get('on_since') ?? 0);
    if (Date.now() - Math.max(goodUntil, run.startedAt) < this.times.silent) return;
    run.lastError = 'It had stopped reporting.';
    run.kill();
  }

  /**
   * An app's queue, and why it isn't this brain's. The name is in the same file as the messages, and both it and the
   * brain's own name are read each time: a folder can be put back and `messages.brain` can be set while the server runs.
   * A name that can't be read is an error, never the one from before.
   */
  private async look(app: MessageApp, create = false): Promise<{ queue: MessageQueue | null; foreign: string | null }> {
    let brain = await this.options.brain.id();
    while (this.replaced(app)) {
      await this.letGo(app);
      this.queues.delete(app);
      brain = await this.options.brain.id();
    }
    if (this.stopping.signal.aborted) throw new NotOurs('The server is stopping.');
    const fresh = create && !this.queue(app);
    const queue = this.queue(app, create);
    if (!queue) return { queue, foreign: null };
    const owner = queue.get('brain') ?? (fresh || this.options.brain.host ? queue.tx(() => {
      if (!queue.get('brain')) queue.set('brain', brain);
      return queue.get('brain');
    }) : null);
    if (owner === brain) {
      this.foreignSince.delete(app);
      return { queue, foreign: null };
    }
    if (!this.foreignSince.has(app)) {
      this.foreignSince.set(app, new Date().toISOString());
      // Only here, where the machine's owner reads it: with that name anyone who may write to this brain could take the messages.
      if (owner) this.options.log(`[messages] ${app} belongs to another brain. To save its messages in this one from now on: gbrain config set ${MESSAGES_BRAIN_KEY} ${owner}`);
    }
    return { queue, foreign: owner ? 'The messages of this app on this machine belong to another gbrain brain, so this one leaves them alone. The log of this server names the command that brings them here.'
      : 'The messages of this app on this machine are its main brain’s, so this one leaves them alone.' };
  }

  /** The queue for work on it; null when the app was never used here. Throws `NotOurs` when another server does that work. */
  private async ours(app: MessageApp, create = false): Promise<MessageQueue | null> {
    const { queue, foreign } = await this.look(app, create);
    if (!queue) return null;
    if (foreign) {
      await this.letGo(app);
      throw new NotOurs(foreign);
    }
    if (!this.locks.has(app)) {
      const lock = holdLock(messagesDir(app, this.root), 'server');
      if (!lock) throw new NotOurs('Another gbrain server on this machine runs the chat apps. Use that one, or stop it.');
      this.locks.set(app, lock);
      noteStart(queue);
    }
    return queue;
  }

  /** `ours`, for work that comes again by itself. */
  private async oursOrLater(app: MessageApp): Promise<MessageQueue | null> {
    try { return await this.ours(app); } catch (error) {
      this.waiting = true;
      if (!(error instanceof NotOurs)) this.options.log(`[messages] ${app} waits: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  private queue(app: MessageApp, create = false): MessageQueue | null {
    const open = this.queues.get(app);
    if (open) return open.queue;
    if (!create && !this.file(app)) return null;
    const queue = openQueue(app, this.root);
    this.queues.set(app, { queue, file: this.file(app)! });
    return queue;
  }

  /** Which file is at the queue's path now. */
  private file(app: MessageApp): string | null {
    const found = statSync(join(messagesDir(app, this.root), 'queue.sqlite'), { bigint: true, throwIfNoEntry: false });
    return found ? `${found.dev}:${found.ino}` : null;
  }

  /** The folder was put back or taken away while the queue was open here, so what is open is no longer the app's file. */
  private replaced(app: MessageApp): boolean {
    const open = this.queues.get(app);
    return open !== undefined && open.file !== this.file(app);
  }

  /** Ends all work on an app, so that whoever its messages belong to can go on. */
  private async letGo(app: MessageApp): Promise<void> {
    const run = isCollected(app) ? this.running.get(app) : undefined;
    if (run) await this.end(run, 'stop', this.times.stop);
    this.locks.get(app)?.close();
    this.locks.delete(app);
  }

  private turn<T>(app: Collected, work: () => Promise<T>): Promise<T> {
    const next = (this.turns.get(app) ?? Promise.resolve()).then(work, work);
    this.turns.set(app, next.catch(() => {}));
    return next;
  }

  private later(name: string, ms: number, work: () => void): void {
    clearTimeout(this.timers.get(name));
    if (this.stopping.signal.aborted) return;
    const timer = setTimeout(work, ms);
    timer.unref?.();
    this.timers.set(name, timer);
  }

  /** Brings an app to where it belongs after a start of the server or the end of its collector. */
  private async resume(app: Collected): Promise<void> {
    const queue = await this.oursOrLater(app);
    if (!queue || this.running.has(app)) return;
    if (!LOGINS[app].exists(queue)) {
      // Its folder is no part of a backup, so after a restore the owner has to link again.
      if (isLinked(queue) && !queue.get('problem')?.includes('"logged_out"')) finishRun(queue, startRun(queue), { ok: false, code: 'logged_out', message: 'The login of this app isn’t on this server any more.' }, UNTIL_LINKED);
      if (!LOGINS[app].left(queue) || Date.now() < (this.reread.get(app) ?? 0)) return;
      this.reread.set(app, Date.now() + this.times.reread);
      this.launch(app, queue, null, null, { leftover: true });
      return;
    }
    // Turned off, or a link that never finished, and the server stopped before the login was gone.
    if (!isLinked(queue)) { await this.unlink(app, queue); return; }
    try { this.launch(app, queue, await this.key(app), null); } catch (error) { this.again(app, queue, error instanceof Error ? error.message : String(error)); }
  }

  private async unlink(app: Collected, queue: MessageQueue): Promise<boolean> {
    let told = false;
    if (LOGINS[app].exists(queue)) {
      try {
        const run = this.running.get(app) ?? this.launch(app, queue, await this.key(app), null);
        await this.end(run, 'unlink', this.times.unlink);
        told = run.told;
      } catch (error) { this.options.log(`[messages] ${app} could not be told that its link has ended: ${error instanceof Error ? error.message : String(error)}`); }
    }
    const left = this.running.get(app);
    if (left) await this.end(left, 'stop', this.times.stop);
    LOGINS[app].forget(queue);
    if (LOGINS[app].key) await this.options.vault.delete(keyId(app));
    return told;
  }

  private key(app: Collected, create = false): Promise<string | null> {
    return LOGINS[app].key ? loginKey(this.options.vault, app, create) : Promise.resolve(null);
  }

  private launch(app: Collected, queue: MessageQueue, key: string | null, pairing: Pairing | null, what: Pick<CollectorStart, 'pair' | 'leftover'> = {}): Running {
    const { cmd, env } = this.options.command ?? collectorCommand();
    const child = bunSpawn(cmd, { env, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
    const write = (value: unknown) => { try { child.stdin.write(`${JSON.stringify(value)}\n`); void child.stdin.flush(); } catch { /* it has ended; `exited` says so */ } };
    write({ app, root: this.root, brain: queue.get('brain')!, key, ...what } satisfies CollectorStart);
    const run: Running = { send: write, kill: () => child.kill('SIGKILL'), exited: Promise.resolve(0), startedAt: Date.now(), pairing, told: false, lastError: null, leftover: !!what.leftover, queue };
    this.running.set(app, run);
    const reading = (async () => { for await (const line of splitJsonLines(child.stdout)) this.heard(run, JSON.parse(line) as CollectorMessage); })()
      .catch(error => this.options.log(`[messages] the ${app} collector said something unreadable: ${error instanceof Error ? error.message : String(error)}`));
    run.exited = child.exited.then(async code => {
      await reading;
      this.running.delete(app);
      this.ended(app, run, code);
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

  private ended(app: Collected, run: Running, code: number): void {
    const { pairing, queue } = run;
    if (run.leftover) {
      if (code !== ENDED && !this.stopping.signal.aborted) this.options.log(`[messages] what ${app} left unread could not be read: ${run.lastError ?? `it ended with code ${code}`}`);
      return;
    }
    if (pairing && !['connected', 'failed', 'expired'].includes(pairing.status)) {
      const linked = isLinked(queue);
      Object.assign(pairing, { status: linked ? 'connected' : 'failed', code: null, code_expires_at: null,
        problem: linked ? null : { code: 'not_started', message: run.lastError ?? 'The link could not be started.' } });
    }
    if (this.stopping.signal.aborted || !isOn(queue) || code === ENDED) return;
    if (Date.now() - run.startedAt >= this.times.steady) this.failures.delete(app);
    this.again(app, queue, code === ALREADY_RUNNING ? 'Another collector is still running.' : run.lastError ?? `It ended with code ${code}.`);
  }

  private again(app: Collected, queue: MessageQueue, reason: string): void {
    const failures = (this.failures.get(app) ?? 0) + 1;
    this.failures.set(app, failures);
    const wait = this.times.restarts[Math.min(failures, this.times.restarts.length) - 1]!;
    this.options.log(`[messages] the ${app} collector stopped (${failures}): ${reason} It starts again in ${Math.round(wait / 1000)} s.`);
    if (failures >= SHOWN_AFTER) finishRun(queue, startRun(queue), { ok: false, code: 'restart_failed', message: `The collector stopped ${failures} times. ${reason}` }, wait + 2 * 60_000);
    this.later(`restart:${app}`, wait, () => { this.timers.delete(`restart:${app}`); void this.turn(app, () => this.resume(app)); });
  }

  private async end(run: Running, how: 'stop' | 'unlink', ms: number): Promise<void> {
    run.send(how);
    if (await within(ms, run.exited) === null) { run.kill(); await run.exited; }
  }
}
