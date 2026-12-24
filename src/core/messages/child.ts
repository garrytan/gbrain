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
import { holdLock, messagesDir, openQueue, type MessageQueue } from './queue.ts';
import { collectSignal, readLeftSignal, type SignalOptions } from './signal/collector.ts';
import { ensureProgram, SIGNAL_CLI } from './signal/program.ts';
import type { Baileys, CollectorEvent, WhatsAppOptions } from './whatsapp/collector.ts';

export interface CollectorStart {
  app: 'whatsapp' | 'signal';
  root: string;
  /** The brain the messages belong to, as the server read it from its file. */
  brain: string;
  /** Base64, 32 bytes; null for Signal, whose program keeps its login by itself. */
  key: string | null;
  /** The app isn't linked any more: what it left is read, and nothing is connected. */
  leftover?: true;
  pair?: WhatsAppOptions['pair'];
}
export type CollectorMessage = CollectorEvent | { type: 'unlinked'; told: boolean } | { type: 'failed'; message: string };

/** The exit code when another collector already runs for this app. */
export const ALREADY_RUNNING = 75;
/** The exit code when collecting ended for good, so that it isn't started again. */
export const ENDED = 0;

const send = (message: CollectorMessage): void => { try { writeSync(1, `${JSON.stringify(message)}\n`); } catch { /* the server has gone; the input's end stops us */ } };

/** The queue the server meant. A folder put back in the meantime has another file at the same path, maybe another brain's. */
export function ownQueue({ app, root, brain }: Pick<CollectorStart, 'app' | 'root' | 'brain'>): MessageQueue {
  const queue = openQueue(app, root);
  if (queue.get('brain') === brain) return queue;
  queue.close();
  throw new Error('The messages here belong to another brain now.');
}

type TestOptions = Pick<WhatsAppOptions, 'connection' | 'waits' | 'newestVersion'> & { signal?: Pick<SignalOptions, 'program' | 'waits'> };

export async function runCollector(test: TestOptions = {}): Promise<number> {
  process.umask(0o077);
  // The WhatsApp library writes session keys to the console when a session ends.
  for (const name of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) console[name] = () => {};
  const abort = (error: unknown): never => {
    send({ type: 'failed', message: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  };
  process.on('uncaughtException', abort);
  process.on('unhandledRejection', abort);

  const lines = splitJsonLines(Bun.stdin.stream());
  const first = await lines.next();
  if (first.done) throw new Error('The collector was started without a word from its server.');
  const start = JSON.parse(first.value) as CollectorStart;
  const queue = ownQueue(start);
  // Waits a little: the collector of a server that has just been restarted may still be stopping.
  const lock = holdLock(messagesDir(start.app, start.root), 'collector', 10_000);
  if (!lock) return ALREADY_RUNNING;
  // Closing it here also keeps it in use: a lock nothing refers to any more is garbage, and then nobody holds it.
  try { return await collect(start, queue, lines, abort, test); } finally { lock.close(); }
}

async function collect(start: CollectorStart, queue: MessageQueue, lines: AsyncIterable<string>, abort: (error: unknown) => never, test: TestOptions): Promise<number> {
  // Any word from the server, or its end, means stop; an arrival that isn't read yet stays.
  if (start.leftover) void lines[Symbol.asyncIterator]().next().then(() => process.exit(ENDED));
  if (start.app === 'signal') {
    if (start.leftover) { await readLeftSignal(queue); return ENDED; }
    const program = test.signal?.program ?? await ensureProgram(SIGNAL_CLI, join(start.root, 'packages'));
    return serve(collectSignal({ queue, program, pair: !!start.pair, emit: send, abort, waits: test.signal?.waits }), lines, abort);
  }
  const { WHATSAPP_PACKAGES } = await import('./whatsapp/package-list.ts');
  const { collectWhatsApp } = await import('./whatsapp/collector.ts');
  const { makeDirectory } = await import('./whatsapp/directory.ts');
  const { readArrival } = await import('./whatsapp/read.ts');
  const folder = await ensurePackages(WHATSAPP_PACKAGES, join(start.root, 'packages'));
  const baileys = await import(pathToFileURL(join(folder, WHATSAPP_PACKAGES.entry)).href) as Baileys;
  if (start.leftover) {
    await queue.readArrivals(arrival => readArrival(arrival, makeDirectory(queue), baileys), { retry: true });
    return ENDED;
  }
  if (!start.key) throw new Error('The collector was started without its login key.');
  const { signal: _, ...connection } = test;
  return serve(collectWhatsApp({ queue, key: Buffer.from(start.key, 'base64'), baileys, pair: start.pair, emit: send, abort, ...connection }), lines, abort);
}

/** Runs a collector until it has ended for good or the server says so. */
async function serve(collector: { done: Promise<void>; stop(): Promise<void>; unlink(): Promise<boolean> }, lines: AsyncIterable<string>, abort: (error: unknown) => never): Promise<number> {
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
