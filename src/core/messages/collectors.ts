/**
 * Runs the chat apps' collectors for `gbrain serve --http` and saves what they receive. Each collector is a process of
 * its own (child.ts); this one starts it, starts it again when it stops, and holds the links being made. A second server
 * on the same folder does nothing until the first has gone, and one with another brain never touches it.
 */
import type { Database } from 'bun:sqlite';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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
import { finishRun, isOn, messageConnection, startRun, turnOff, type MessageConnection } from './status.ts';
import { MESSAGE_APPS, MESSAGES_BRAIN_KEY, type MessageApp } from './types.ts';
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
const COLLECTED: readonly Collected[] = ['whatsapp'];
export const isCollected = (app: MessageApp): app is Collected => (COLLECTED as readonly MessageApp[]).includes(app);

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
  /**
   * The brain the pages go into. The folder belongs to the first brain that uses it, so that no other one on this machine
   * gets the owner's messages. `host`: whether it may take a folder that belongs to none yet without being asked.
   */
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
}

export class PairingRefused extends Error {}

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
  private readonly queues = new Map<MessageApp, MessageQueue>();
  private readonly running = new Map<Collected, Running>();
  private readonly pairings = new Map<Collected, Pairing>();
  private readonly failures = new Map<Collected, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Turning off, linking and starting one app never overlap. */
  private readonly turns = new Map<Collected, Promise<unknown>>();
  private lock: Database | null = null;
  private saving: Promise<void> | null = null;
  /** The brain this folder belongs to when that isn't ours, and since when we know. */
  private foreign: { brain: string; since: string } | null = null;
  private readonly reread = new Map<Collected, number>();
  private readonly stopping = new AbortController();

  constructor(private readonly options: CollectorsOptions) {
    this.root = options.root ?? gbrainPath('messages');
    this.times = { ...TIMES, ...options.times };
  }

  /** Starts every app that is on. */
  start(): void { void this.begin(); }

  private async begin(): Promise<void> {
    // Without a folder nobody has connected an app, and there is nothing to hold.
    const ready = !existsSync(this.root) || await this.owned();
    if (this.stopping.signal.aborted) return;
    if (!ready) { this.later('own', this.times.takeOver, () => this.start()); return; }
    for (const app of COLLECTED) {
      const queue = this.queue(app);
      if (queue) noteStart(queue);
      void this.turn(app, () => this.resume(app));
    }
    this.later('save', Math.min(this.times.first, this.times.save), () => void this.saveLoop());
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    for (const timer of this.timers.values()) clearTimeout(timer);
    await Promise.all([...this.running.values()].map(run => this.end(run, 'stop', this.times.stop)));
    await this.saving;
    for (const queue of this.queues.values()) queue.close();
    this.queues.clear();
    this.lock?.close();
    this.lock = null;
  }

  list(): MessageConnection[] {
    return COLLECTED.map(app => this.connection(app));
  }

  connection(app: MessageApp): MessageConnection {
    const none = { app, account_label: null, last_message_at: null, last_ok_at: null, report_good_until: null, off_since: null, unsaved_messages: 0, held_groups: 0, possible_gap: null };
    if (this.foreign) return { ...none, state: 'needs_you', problem: { code: 'other_brain', message: this.notHere(), since: this.foreign.since } };
    const queue = this.queue(app);
    return queue ? messageConnection(queue) : { ...none, state: 'off', problem: null };
  }

  pairing(app: Collected): Pairing | null { return this.pairings.get(app) ?? null; }

  /** Starts a link and ends an open one. */
  startPairing(app: Collected, pair: NonNullable<CollectorStart['pair']>): Promise<Pairing> {
    return this.turn(app, async () => {
      if (!await this.own(true)) throw new PairingRefused(this.notHere());
      const queue = this.queue(app, true)!;
      if (isOn(queue) && WhatsAppLogin.exists(queue)) throw new PairingRefused('It is linked already. Turn it off first to link another phone.');
      const before = this.running.get(app);
      if (before) await this.end(before, 'stop', this.times.stop);
      WhatsAppLogin.forget(queue);
      const pairing: Pairing = { id: randomUUID(), app, method: pair.method, status: 'preparing', code: null, code_expires_at: null, problem: null };
      const key = await loginKey(this.options.vault, app, true);
      this.pairings.set(app, pairing);
      this.launch(app, key, pairing, pair);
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
      if (!existsSync(this.root)) return false;
      if (!await this.own()) throw new PairingRefused(this.notHere());
      const queue = this.queue(app);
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
    if (!existsSync(this.root) || !await this.owned()) return;
    for (const app of MESSAGE_APPS) {
      const queue = this.queue(app);
      if (!queue || this.stopping.signal.aborted) continue;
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
    if (existsSync(this.root) && await this.owned()) {
      void this.save();
      this.endSilent();
      // An app turned on from outside this process, by moving a login here, or one that left something unread.
      for (const app of COLLECTED) {
        const queue = this.queue(app);
        if (queue && !this.running.has(app) && !this.timers.has(`restart:${app}`) && (isOn(queue) || queue.arrivalCount())) void this.turn(app, () => this.resume(app));
      }
    }
    this.later('save', this.times.save, () => void this.saveLoop());
  }

  /** A collector that is still there but has long stopped reporting is ended, so that it starts again. */
  private endSilent(): void {
    for (const [app, run] of this.running) {
      const queue = this.queue(app)!;
      const goodUntil = run.leftover ? 0 : Number(queue.get('good_until') ?? queue.get('on_since') ?? 0);
      if ((!run.leftover && !isOn(queue)) || Date.now() - Math.max(goodUntil, run.startedAt) < this.times.silent) continue;
      run.lastError = 'It had stopped reporting.';
      run.kill();
    }
  }

  /** Whether this server runs the apps here: the folder is our brain's, and no other server holds it. `claim` takes a folder that belongs to none. */
  private async own(claim = this.options.brain.host): Promise<boolean> {
    if (this.lock) return true;
    const brain = await this.options.brain.id();
    if (this.lock) return true;
    if (this.stopping.signal.aborted) return false;
    const path = join(this.root, 'brain');
    const belongsTo = () => (existsSync(path) ? readFileSync(path, 'utf8').trim() : '');
    const isOurs = (): boolean => {
      const other = belongsTo();
      this.foreign = other && other !== brain ? { brain: other, since: this.foreign?.since ?? new Date().toISOString() } : null;
      return other ? other === brain : claim;
    };
    if (!isOurs()) return false;
    const lock = holdLock(this.root, 'server');
    if (!lock) return false;
    if (!isOurs()) { lock.close(); return false; }
    if (!belongsTo()) writeFileSync(path, `${brain}\n`, { mode: 0o600 });
    this.lock = lock;
    return true;
  }

  /** `own`, for work that comes again by itself: false when the brain can't be asked now. */
  private async owned(): Promise<boolean> {
    try { return await this.own(); } catch (error) {
      this.options.log(`[messages] the chat apps wait: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private notHere(): string {
    return this.foreign ? `The chat apps on this machine belong to another gbrain brain, so this one leaves them alone. To save them in this one from now on: gbrain config set ${MESSAGES_BRAIN_KEY} ${this.foreign.brain}`
      : 'Another gbrain server on this machine runs the chat apps. Use that one, or stop it.';
  }

  private queue(app: MessageApp, create = false): MessageQueue | null {
    const open = this.queues.get(app);
    if (open) return open;
    if (!create && !existsSync(join(messagesDir(app, this.root), 'queue.sqlite'))) return null;
    const queue = openQueue(app, this.root);
    this.queues.set(app, queue);
    return queue;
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
    const queue = this.queue(app);
    if (!queue || this.running.has(app) || this.stopping.signal.aborted) return;
    if (!WhatsAppLogin.exists(queue)) {
      if (!queue.arrivalCount() || Date.now() < (this.reread.get(app) ?? 0)) return;
      this.reread.set(app, Date.now() + this.times.reread);
      this.launch(app, null, null);
      return;
    }
    // Turned off, or a link that never finished, and the server stopped before the login was gone.
    if (!isOn(queue)) { await this.unlink(app, queue); return; }
    try { this.launch(app, await loginKey(this.options.vault, app), null); } catch (error) { this.again(app, error instanceof Error ? error.message : String(error)); }
  }

  private async unlink(app: Collected, queue: MessageQueue): Promise<boolean> {
    let told = false;
    if (WhatsAppLogin.exists(queue)) {
      try {
        const run = this.running.get(app) ?? this.launch(app, await loginKey(this.options.vault, app), null);
        await this.end(run, 'unlink', this.times.unlink);
        told = run.told;
      } catch (error) { this.options.log(`[messages] ${app} could not be told that its link has ended: ${error instanceof Error ? error.message : String(error)}`); }
    }
    const left = this.running.get(app);
    if (left) await this.end(left, 'stop', this.times.stop);
    WhatsAppLogin.forget(queue);
    await this.options.vault.delete(keyId(app));
    return told;
  }

  /** Without a key the collector only reads what the app left when its link ended. */
  private launch(app: Collected, key: string | null, pairing: Pairing | null, pair?: CollectorStart['pair']): Running {
    const { cmd, env } = this.options.command ?? collectorCommand();
    const child = bunSpawn(cmd, { env, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
    const write = (value: unknown) => { try { child.stdin.write(`${JSON.stringify(value)}\n`); void child.stdin.flush(); } catch { /* it has ended; `exited` says so */ } };
    write({ app, root: this.root, key, ...(pair ? { pair } : {}) } satisfies CollectorStart);
    const run: Running = { send: write, kill: () => child.kill('SIGKILL'), exited: Promise.resolve(0), startedAt: Date.now(), pairing, told: false, lastError: null, leftover: key === null };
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
    const { pairing } = run;
    const queue = this.queue(app);
    if (run.leftover) {
      if (code !== ENDED && !this.stopping.signal.aborted) this.options.log(`[messages] what ${app} left unread could not be read: ${run.lastError ?? `it ended with code ${code}`}`);
      return;
    }
    if (pairing && !['connected', 'failed', 'expired'].includes(pairing.status)) {
      const linked = queue !== null && isOn(queue);
      Object.assign(pairing, { status: linked ? 'connected' : 'failed', code: null, code_expires_at: null,
        problem: linked ? null : { code: 'not_started', message: run.lastError ?? 'The link could not be started.' } });
    }
    if (this.stopping.signal.aborted || !queue || !isOn(queue) || code === ENDED) return;
    if (Date.now() - run.startedAt >= this.times.steady) this.failures.delete(app);
    this.again(app, code === ALREADY_RUNNING ? 'Another collector is still running.' : run.lastError ?? `It ended with code ${code}.`);
  }

  private again(app: Collected, reason: string): void {
    const queue = this.queue(app)!;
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
