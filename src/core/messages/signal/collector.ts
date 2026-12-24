/**
 * Receives Signal messages as a linked device. signal-cli (program.ts) does the talking; this links it, starts it, and
 * turns what it writes into messages in the queue. It only reads: it is never asked to send anything.
 *
 * signal-cli writes each message as one line straight into a file next to the queue, so nothing gets lost when this
 * process ends first. A line leaves its file for the queue in one transaction with the place reached in the file.
 */
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statfsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { bunSpawn } from '../../spawn.ts';
import { JsonLines, splitJsonLines } from '../json-lines.ts';
import type { PairingProblem } from '../pairing.ts';
import type { MessageQueue } from '../queue.ts';
import { finishRun, startRun, turnOn, UNTIL_LINKED } from '../status.ts';
import type { CollectorEvent } from '../whatsapp/collector.ts';
import { isUnreadable, lineKey, readLine, signalDirectory, type SignalLine } from './read.ts';

/** Part of the name of the login and of every file here, so that after a folder was put back no queue takes another one's. */
function idOf(queue: MessageQueue): string {
  return queue.get('id') ?? queue.tx(() => {
    if (!queue.get('id')) queue.set('id', randomUUID().slice(0, 8));
    return queue.get('id')!;
  });
}
const loginFolder = (queue: MessageQueue): string => join(dirname(queue.path), 'login', idOf(queue));

/** The signal-cli processes on this login. One may be left from a collector that ended before it could write anything down. */
function programsOn(login: string): number[] {
  return readdirSync('/proc').map(Number).filter(pid => pid > 0 && isOn(pid, login));
}
function isOn(pid: number, login: string): boolean {
  // silent-read-ok: a process that is gone has no such file
  try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(`\0-d\0${login}\0`); } catch { return false; }
}
function tell(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
  try { process.kill(pid, signal); } catch { /* it has ended */ }
}
/** Waits for a program's end after asking for it; one that is killed may lose the message it is working on. */
async function end(pid: number, exited: () => boolean, ms: number): Promise<void> {
  tell(pid, 'SIGTERM');
  for (const until = Date.now() + ms; Date.now() < until; await Bun.sleep(50)) if (exited()) return;
  tell(pid, 'SIGKILL');
  while (!exited()) await Bun.sleep(20);
}
/** Two programs must never receive on one login, and a file is only done with once nobody writes to it. */
async function endLeftOver(queue: MessageQueue, ms: number): Promise<void> {
  const login = loginFolder(queue);
  await Promise.all(programsOn(login).map(pid => end(pid, () => !isOn(pid, login), ms)));
}

/** The login signal-cli keeps in a folder of its own. It isn't encrypted, so backups have to leave that folder out. */
export const SignalLogin = {
  exists: (queue: MessageQueue): boolean => existsSync(loginFolder(queue)),
  /** Whether something that arrived is still to be read. */
  left: (queue: MessageQueue): boolean => queue.arrivalCount() > 0 || written(queue).length > 0 || unread(queue).length > 0,
  /** Deletes the login. What has arrived stays, so its messages still reach their pages. */
  forget(queue: MessageQueue): void {
    const login = loginFolder(queue);
    if (existsSync(login)) for (const pid of programsOn(login)) tell(pid, 'SIGKILL');
    rmSync(login, { recursive: true, force: true });
  },
};

const WAITS = {
  /** Between two looks at what signal-cli has written. */
  look: 500,
  report: 45_000, first: 5000, most: 5 * 60_000,
  /** How long signal-cli gets to end. */
  end: 20_000,
  /** How long it may be without a connection before the owner sees it, and before it is started again. */
  unconnected: 2 * 60_000, stuck: 10 * 60_000,
  /** It is started anew this often, so that no file and no program gets old. */
  fresh: 24 * 60 * 60_000,
  /** It could not write down a message that it still has; it reads it again when it is started. */
  retry: 10 * 60_000,
  unreadable: 10 * 60_000, outdated: 24 * 60 * 60_000,
  /** How long the sender's phone gets to send a message again that could not be decrypted. */
  unread: 24 * 60 * 60_000,
  names: 60_000,
};
const GOOD_FOR = 2 * 60_000 + 15_000;
/** signal-cli can't write a message down on a full disk, and Signal sends each one once: below this it is stopped, and Signal keeps them. */
const KEEP_FREE = 256 * 1024 * 1024;
/** How many codes one link may show, two minutes each. */
const CODES = 3;

export interface SignalOptions {
  queue: MessageQueue;
  /** The checked program. */
  program: string;
  pair?: boolean;
  emit?: (event: CollectorEvent) => void;
  abort: (error: unknown) => never;
  /** Tests only. */
  waits?: Partial<typeof WAITS>;
  freeBytes?: () => number;
}
export interface SignalCollector {
  done: Promise<void>;
  stop(): Promise<void>;
  /** Forgets the login. A linked device can't tell Signal so; the owner removes it on his phone. */
  unlink(): Promise<boolean>;
}

/** A linked device pauses twice a second for as long as the server runs, so each pause takes its listener away again. */
export const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  if (signal.aborted) return resolve();
  const over = () => { clearTimeout(timer); signal.removeEventListener('abort', over); resolve(); };
  const timer = setTimeout(over, ms);
  signal.addEventListener('abort', over);
});

/** What a line that was cut off still says: whose message it was, so that its chat can say that one is missing. */
function cutLine(raw: string): SignalLine {
  const said = new Map<string, string>();
  for (const [, name, value] of raw.matchAll(/"(sourceNumber|sourceUuid|sourceDevice|timestamp)":"?([^",}]+)/g)) if (!said.has(name!) && value !== 'null') said.set(name!, value!);
  return { exception: { type: 'CutOff' }, envelope: { sourceNumber: said.get('sourceNumber'), sourceUuid: said.get('sourceUuid'), sourceDevice: Number(said.get('sourceDevice')) || null, timestamp: Number(said.get('timestamp')) || Date.now() } };
}

/** signal-cli writes a line's end on its own, so the last line can lack it and still be whole. */
function isComplete(raw: string): boolean {
  // silent-read-ok: a line that was cut off is no JSON; its chat says that one is missing
  try { JSON.parse(raw); return true; } catch { return false; }
}

/** The files signal-cli wrote or writes, oldest first, by their number. */
function written(queue: MessageQueue): number[] {
  const id = idOf(queue);
  return readdirSync(dirname(queue.path)).map(name => /^arrived-(\w+)-(\d+)\.jsonl$/.exec(name)).filter(found => found?.[1] === id).map(found => Number(found![2])).sort((a, b) => a - b);
}
const file = (queue: MessageQueue, kind: 'arrived' | 'said', n: number): string => join(dirname(queue.path), `${kind}-${idOf(queue)}-${n}.${kind === 'arrived' ? 'jsonl' : 'log'}`);

/** Reads a file from `offset` on, in parts, until its end as it is now. */
function* partsFrom(path: string, offset: number): Generator<Buffer> {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    for (let at = offset; at < size;) {
      const part = Buffer.alloc(Math.min(1 << 20, size - at));
      const n = readSync(fd, part, 0, part.length, at);
      if (!n) return;
      at += n;
      yield part.subarray(0, n);
    }
  } finally { closeSync(fd); }
}

/** Takes new complete lines into the queue. `writing`: the file a running program still writes to; the others end here. */
function takeLines(queue: MessageQueue, writing: number | null): void {
  for (const n of written(queue)) {
    const reached = Number(queue.get(`arrived-${n}`) ?? 0);
    // A shorter file was put back from a copy: all of it again, since a message that is here already counts once.
    const from = reached > statSync(file(queue, 'arrived', n)).size ? 0 : reached;
    const lines = new JsonLines();
    let at = from;
    for (const part of partsFrom(file(queue, 'arrived', n), from)) {
      at += part.length;
      const complete = lines.push(part);
      queue.tx(() => {
        for (const line of complete) queue.arrive(line, null);
        queue.set(`arrived-${n}`, String(at - lines.pendingBytes));
      });
    }
    if (n === writing) continue;
    const cut = [...lines.push(Buffer.from('\n'))][0];
    queue.tx(() => {
      if (cut) queue.arrive(isComplete(cut) ? cut : JSON.stringify(cutLine(cut)), null);
      queue.set(`arrived-${n}`, String(at));
    });
    for (const kind of ['arrived', 'said'] as const) rmSync(file(queue, kind, n), { force: true });
    queue.set(`arrived-${n}`, null);
  }
}

interface Unreadable { since: number; n: number }

/** Lines about messages that could not be decrypted and may come again. */
function unread(queue: MessageQueue, before = Number.MAX_SAFE_INTEGER): Array<{ id: string; wire: string }> {
  queue.db.exec('CREATE TABLE IF NOT EXISTS unread (id TEXT PRIMARY KEY, wire TEXT NOT NULL, since INTEGER NOT NULL)');
  return queue.db.query<{ id: string; wire: string }, [number]>('SELECT id,wire FROM unread WHERE since<?').all(before);
}

/** Turns taken lines into messages. One that could not be decrypted waits: Signal asks its sender for it again. */
async function readTaken(queue: MessageQueue, retry: boolean): Promise<number> {
  unread(queue);
  const directory = signalDirectory(queue);
  const { added } = await queue.readArrivals(({ raw, receivedAt }) => {
    const line = JSON.parse(raw) as SignalLine;
    const key = lineKey(line);
    if (isUnreadable(line)) {
      const before = JSON.parse(queue.get('unreadable') ?? 'null') as Unreadable | null;
      queue.set('unreadable', JSON.stringify({ since: before?.since ?? receivedAt, n: (before?.n ?? 0) + 1 }));
      if (key) queue.db.query('INSERT OR IGNORE INTO unread(id,wire,since) VALUES(?,?,?)').run(key, raw, receivedAt);
      return [];
    }
    const messages = readLine(line, directory);
    if (messages.length) queue.set('unreadable', null);
    if (key && messages.length) queue.db.query('DELETE FROM unread WHERE id=?').run(key);
    return messages;
  }, { retry });
  return added;
}

function giveUpUnread(queue: MessageQueue, before?: number): void {
  const directory = signalDirectory(queue);
  for (const { id, wire } of unread(queue, before)) {
    queue.tx(() => {
      queue.receive(readLine(JSON.parse(wire) as SignalLine, directory, true));
      queue.db.query('DELETE FROM unread WHERE id=?').run(id);
    });
  }
}

/** Reads what was left when the link ended; nobody sends a message again to a device that is gone. */
export async function readLeftSignal(queue: MessageQueue): Promise<void> {
  await endLeftOver(queue, WAITS.end);
  takeLines(queue, null);
  await readTaken(queue, true);
  giveUpUnread(queue);
}

export function collectSignal(options: SignalOptions): SignalCollector {
  const { queue, program, abort } = options;
  const waits = { ...WAITS, ...options.waits };
  const emit = options.emit ?? (() => {});
  const login = loginFolder(queue);
  if (options.pair && SignalLogin.exists(queue)) throw new Error('Signal is linked already; a second link would replace it.');
  const freeBytes = options.freeBytes ?? (() => { const { bavail, bsize } = statfsSync(dirname(queue.path)); return bavail * bsize; });
  const stopping = new AbortController();
  /** No settings of another signal-cli on this machine count. */
  const env = () => ({ ...process.env, HOME: login, XDG_DATA_HOME: login, XDG_CONFIG_HOME: login }) as Record<string, string>;

  async function link(): Promise<PairingProblem | null | 'linked'> {
    mkdirSync(login, { recursive: true, mode: 0o700 });
    const child = bunSpawn([program, '-d', login, '-o', 'json', 'jsonRpc', '--receive-mode=manual'], { env: env(), stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
    const stop = () => child.kill('SIGTERM');
    stopping.signal.addEventListener('abort', stop, { once: true });
    const answers = splitJsonLines(child.stdout);
    let n = 0;
    const ask = async (method: string, params?: object): Promise<{ result?: Record<string, string | null>; error?: { message?: string } }> => {
      const id = String(++n);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`);
      await child.stdin.flush();
      for (;;) {
        const { value, done } = await answers.next();
        if (done) return { error: { message: 'signal-cli ended.' } };
        const answer = JSON.parse(value) as { id?: string; result?: Record<string, string | null>; error?: { message?: string } };
        if (answer.id === id) return answer;
      }
    };
    try {
      for (let codes = 0; codes < CODES && !stopping.signal.aborted; codes++) {
        const code = (await ask('startLink')).result?.deviceLinkUri;
        if (stopping.signal.aborted) return null;
        if (!code) return { code: 'service_unreachable', message: 'Signal can’t be reached.' };
        emit({ type: 'code', code, expires_at: null });
        const { result, error } = await ask('finishLink', { deviceLinkUri: code, deviceName: 'GBrain' });
        if (result?.aci) {
          const { aci, number } = result;
          const before = queue.get('account');
          if (before && before !== aci) return { code: 'other_account', message: 'That phone uses another Signal account. It lists GBrain under Linked devices now; remove it there.' };
          queue.tx(() => {
            turnOn(queue, `…${(number ?? aci!).slice(-4)}`);
            queue.set('account', aci!);
            queue.set('unreadable', null);
          });
          return 'linked';
        }
        if (stopping.signal.aborted) return null;
        if (!/timed out/i.test(error?.message ?? '')) return { code: 'refused', message: 'Signal did not accept the link.' };
      }
      return null;
    } finally {
      stopping.signal.removeEventListener('abort', stop);
      await end(child.pid, () => child.exitCode !== null || child.signalCode !== null, waits.end);
    }
  }

  /** The names of people the owner writes to first; everybody else's name comes with his message. */
  async function readNames(account: string): Promise<void> {
    const child = bunSpawn([program, '-d', login, '-a', account, '-o', 'json', 'listContacts'], { env: env(), stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
    const kill = () => child.kill('SIGKILL');
    const timer = setTimeout(kill, waits.names);
    stopping.signal.addEventListener('abort', kill, { once: true });
    try {
      const directory = signalDirectory(queue);
      for (const { number, uuid, name, profile, nickName } of JSON.parse(await new Response(child.stdout).text() || '[]') as Array<Record<string, any>>) {
        if (number && uuid) directory.same(uuid, number);
        const shown = nickName || name || [profile?.givenName, profile?.familyName].filter(Boolean).join(' ');
        if (shown && (number || uuid)) directory.rename(number || uuid, shown, true);
      }
    } catch { /* silent-read-ok: a chat whose name isn't known yet is saved without it */ } finally { clearTimeout(timer); stopping.signal.removeEventListener('abort', kill); await child.exited; }
  }

  const failed = (code: string, message: string, goodFor = GOOD_FOR) => finishRun(queue, startRun(queue), { ok: false, code, message }, goodFor);
  let received = 0;
  const take = async (writing: number | null, retry = false) => {
    takeLines(queue, writing);
    received += await readTaken(queue, retry);
  };

  /** One run of signal-cli, from its start until its end. */
  async function receive(account: string): Promise<{ ended: 'over' | 'planned' | 'failed'; wasConnected: boolean; code: number | null }> {
    const n = Math.max(0, Number(queue.get('arrived-last')), ...written(queue)) + 1;
    queue.set('arrived-last', String(n));
    const [out, said] = (['arrived', 'said'] as const).map(kind => openSync(file(queue, kind, n), 'ax', 0o600)) as [number, number];
    const child = bunSpawn([program, '-v', '-d', login, '-a', account, '--trust-new-identities', 'always', '-o', 'json', 'receive', '--timeout', '-1', '--ignore-attachments', '--ignore-stories', '--ignore-avatars', '--ignore-stickers'],
      { env: env(), stdin: 'ignore', stdout: out, stderr: said });
    closeSync(out);
    closeSync(said);
    const ended = () => child.exitCode !== null || child.signalCode !== null;
    const startedAt = Date.now();
    const heard = new JsonLines();
    let saidAt = 0;
    let connected = false;
    let wasConnected = false;
    let changedAt = startedAt;
    let over = false;
    let retryAt = Infinity;
    const listen = () => {
      for (const part of partsFrom(file(queue, 'said', n), saidAt)) {
        saidAt += part.length;
        for (const line of heard.push(part)) {
          if (/server queue is empty/.test(line)) { if (!connected) changedAt = Date.now(); connected = wasConnected = true; }
          else if (/Connection closed unexpectedly/.test(line)) { if (connected) changedAt = Date.now(); connected = false; }
          else if (/is not registered/.test(line)) over = true;
          else if (/Unknown error when handling messages/.test(line)) retryAt = Math.min(retryAt, startedAt + waits.retry);
        }
      }
    };
    const run = startRun(queue);
    received = 0;
    let reportAt = 0;
    const report = () => {
      const row = JSON.parse(queue.get('unreadable') ?? 'null') as Unreadable | null;
      const age = row ? Date.now() - row.since : 0;
      if (!connected) {
        if (Date.now() - changedAt < waits.unconnected) return;
        finishRun(queue, run, { ok: false, received, code: 'service_unreachable', message: 'Signal can’t be reached. GBrain keeps trying.' }, GOOD_FOR);
      } else {
        finishRun(queue, run, !row || age < waits.unreadable ? { ok: true, received }
          : age < waits.outdated || row.n < 3 ? { ok: false, received, code: 'cannot_decrypt', message: 'Signal messages arrive that GBrain can’t decrypt yet. Their senders’ phones were asked for them again.' }
          : { ok: false, received, code: 'login_outdated', message: 'GBrain can’t decrypt Signal messages any more. Turn Signal off and link it again.' }, GOOD_FOR);
      }
      reportAt = Date.now() + waits.report;
    };
    let planned = false;
    try {
      while (!ended()) {
        await pause(waits.look, stopping.signal);
        listen();
        await take(n);
        if (Date.now() >= reportAt) { report(); giveUpUnread(queue, Date.now() - waits.unread); }
        const full = freeBytes() < KEEP_FREE;
        planned = Date.now() - startedAt > waits.fresh || Date.now() > retryAt || (!connected && Date.now() - changedAt > waits.stuck) || full;
        if (stopping.signal.aborted || planned) break;
      }
    } finally { if (!ended()) await end(child.pid, ended, waits.end); }
    listen();
    await take(null);
    return { ended: over ? 'over' : planned || stopping.signal.aborted ? 'planned' : 'failed', wasConnected, code: child.exitCode };
  }

  async function collect(): Promise<void> {
    await endLeftOver(queue, waits.end);
    if (options.pair) {
      const problem = await link();
      if (problem !== 'linked') {
        SignalLogin.forget(queue);
        emit({ type: 'ended', problem });
        return;
      }
      emit({ type: 'connected' });
    }
    const account = queue.get('account');
    if (!account) { SignalLogin.forget(queue); return; }
    await take(null, true);
    for (let failures = 0; !stopping.signal.aborted;) {
      if (freeBytes() < KEEP_FREE) {
        failed('disk_full', 'The disk of this server is almost full, so GBrain has stopped fetching Signal messages. Signal keeps them for now.', waits.most + GOOD_FOR);
        await pause(waits.most, stopping.signal);
        continue;
      }
      await readNames(account);
      if (stopping.signal.aborted) return;
      const { ended, wasConnected, code } = await receive(account);
      if (stopping.signal.aborted) return;
      if (ended === 'over') {
        failed('logged_out', 'Signal ended the link to this server.', UNTIL_LINKED);
        SignalLogin.forget(queue);
        return;
      }
      await take(null, true);
      failures = wasConnected ? 0 : failures + 1;
      if (ended === 'planned' && wasConnected) continue;
      const wait = Math.min(waits.most, waits.first * 2 ** Math.max(0, failures - 1));
      if (failures > 2) failed('service_unreachable', `Signal’s program stopped${code === null ? '' : ` with code ${code}`}. GBrain keeps trying.`, wait + GOOD_FOR);
      await pause(wait, stopping.signal);
    }
  }

  const done = collect().catch(error => abort(error)) as Promise<void>;
  const stop = async () => { stopping.abort(); await done; };
  return { done, stop, async unlink() { await stop(); SignalLogin.forget(queue); return false; } };
}
