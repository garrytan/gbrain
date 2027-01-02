/**
 * One chat app's collector, in a process of its own (collectors.ts starts it). It gets the login's key over its standard
 * input and nothing else: no database address, no model keys, no other settings. When the input ends, the server has
 * gone and the collector stops.
 *
 * In: one line of `CollectorStart`, later `stop` or `unlink`, one JSON value per line. Out: `CollectorEvent`s.
 */
import { writeSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { splitJsonLines } from './json-lines.ts';
import { ensurePackages } from './packages.ts';
import { appOf, type Connection } from './types.ts';
import { holdLock, messagesDir, openQueue, type MessageQueue } from './queue.ts';
import type { Baileys, CollectorEvent, WhatsAppOptions } from './whatsapp/collector.ts';

export interface CollectorStart {
  connection: Connection;
  root: string;
  /** The brain the messages belong to, as the server read it from its file. */
  brain: string;
  /** Base64, 32 bytes. Null when the app isn't linked any more: what it left is read, and nothing is connected. */
  key: string | null;
  pair?: WhatsAppOptions['pair'];
  /** The accounts linked here under another name: linking one of them again would show its messages twice. */
  others?: readonly string[];
}
export type CollectorMessage = CollectorEvent | { type: 'unlinked'; told: boolean } | { type: 'failed'; message: string };

/** The exit code when another collector already runs for this app. */
export const ALREADY_RUNNING = 75;
/** The exit code when collecting ended for good, so that it isn't started again. */
export const ENDED = 0;

const send = (message: CollectorMessage): void => { try { writeSync(1, `${JSON.stringify(message)}\n`); } catch { /* the server has gone; the input's end stops us */ } };

/** The queue the server meant. A folder put back in the meantime has another file at the same path, maybe another brain's. */
export function ownQueue({ connection, root, brain }: Pick<CollectorStart, 'connection' | 'root' | 'brain'>): MessageQueue {
  const queue = openQueue(connection, root);
  if (queue.get('brain') === brain) return queue;
  queue.close();
  throw new Error('The messages here belong to another brain now.');
}

export async function runCollector(test: Pick<WhatsAppOptions, 'connection' | 'waits' | 'newestVersion'> = {}): Promise<number> {
  process.umask(0o077);
  // The WhatsApp library writes session keys to the console when a session ends.
  for (const name of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) console[name] = () => {};
  const abort = (error: unknown): never => {
    send({ type: 'failed', message: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  };
  process.on('uncaughtException', abort);
  process.on('unhandledRejection', abort);

  return runStarted(test, abort).catch(abort);
}

async function runStarted(test: Parameters<typeof collect>[4], abort: (error: unknown) => never): Promise<number> {
  const lines = splitJsonLines(Bun.stdin.stream());
  const first = await lines.next();
  if (first.done) throw new Error('The collector was started without its login key.');
  const start = JSON.parse(first.value) as CollectorStart;
  const queue = ownQueue(start);
  // Waits a little: the collector of a server that has just been restarted may still be stopping.
  const lock = holdLock(messagesDir(start.connection, start.root), 'collector', 10_000);
  if (!lock) return ALREADY_RUNNING;
  // Closing it here also keeps it in use: a lock nothing refers to any more is garbage, and then nobody holds it.
  try { return await collect(start, queue, lines, abort, test); } finally { lock.close(); }
}

async function collect(start: CollectorStart, queue: MessageQueue, lines: AsyncIterable<string>, abort: (error: unknown) => never, test: Pick<WhatsAppOptions, 'connection' | 'waits' | 'newestVersion'>): Promise<number> {
  if (appOf(start.connection) !== 'whatsapp') throw new Error('There is no collector for this app.');
  const { WHATSAPP_PACKAGES } = await import('./whatsapp/package-list.ts');
  const { collectWhatsApp } = await import('./whatsapp/collector.ts');
  const { makeDirectory } = await import('./whatsapp/directory.ts');
  const { arrivalReader } = await import('./whatsapp/arrivals.ts');
  const folder = await ensurePackages(WHATSAPP_PACKAGES, join(start.root, 'packages'));
  const baileys = await import(pathToFileURL(join(folder, WHATSAPP_PACKAGES.entry)).href) as Baileys;
  if (start.key === null) {
    // Any word from the server, or its end, means stop; an arrival that isn't read yet stays.
    void lines[Symbol.asyncIterator]().next().then(() => process.exit(ENDED));
    const arrivals = arrivalReader(queue, makeDirectory(queue), baileys, new AbortController().signal);
    await arrivals.read(true);
    // The server starts this again after a while, so a dead address isn't asked for ever.
    for (let round = 0; round < 4 && (await arrivals.history()).late; round++);
    return ENDED;
  }
  const collector = collectWhatsApp({ queue, key: Buffer.from(start.key, 'base64'), baileys, pair: start.pair, others: start.others, emit: send, abort, ...test });
  let unlinking: Promise<void> | null = null;
  void (async () => {
    for await (const line of lines) {
      if (JSON.parse(line) === 'unlink') { await (unlinking ??= collector.unlink().then(told => send({ type: 'unlinked', told }))); return; }
      if (JSON.parse(line) === 'stop') break;
    }
    await collector.stop();
  })().catch(abort);
  await collector.done;
  await unlinking;
  return ENDED;
}

if (import.meta.main) void runCollector().then(code => process.exit(code));
