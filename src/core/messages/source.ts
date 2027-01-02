/** The source of each linked account in the brain: made with its first save, read only by the owner until he shares it. */
import { createHash, randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { isValidTimeZone } from '../cycle/cycle-date.ts';
import type { Collector, CollectorAccount, CollectorSettings, CollectorSource, CollectorStore } from '../connectors/saving.ts';
import { isDeepStrictEqual } from 'node:util';
import { connectionsHere, openQueue, SERVER_WAITS_MS, whenFree, type MessageQueue } from './queue.ts';
import { saveOptionsOf, saveWaiting } from './save.ts';
import { isOn } from './status.ts';
import { appOf, MESSAGES_BRAIN_KEY, type Connection, type MessageApp } from './types.ts';

const NAMES: Record<MessageApp, string> = { whatsapp: 'WhatsApp', signal: 'Signal', imessage: 'iMessage' };
export const messageAppName = (app: MessageApp): string => NAMES[app];

const hash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 32);

/** What the source of an account is found by. Its label has the end of the number, and the number itself is nowhere in the brain. */
export const accountIn = (app: MessageApp, account: string): CollectorAccount => ({ service: app, id: hash(`${app}:${account}`), label: `…${account.slice(-4)}` });

/** Tells whether a source and a queue are the same brain's without giving its name away. */
export const brainMark = (brain: string): string => hash(`brain:${brain}`);

/** The brain's own list of the sources it ever had for chats: with one that is on it and gone, the owner removed it. */
export interface SourcesMade { has(made: string): Promise<boolean>; add(made: string): Promise<void> }
export const messageSourcesMade = (engine: BrainEngine): SourcesMade => ({
  has: async made => !!await engine.getConfig(`messages.made.${made}`),
  add: made => engine.insertConfigIfAbsent(`messages.made.${made}`, '1'),
});

/** Since when a brain's server has the queue of another one; `by` is on that brain's list, so a third one doesn't take its time. */
interface Taken { at: number; by: string }
const takenOf = (queue: MessageQueue): Taken | null => JSON.parse(queue.get('taken') ?? 'null') as Taken | null;

/**
 * Notes whose queue this is, for a server that has just got its lock: `claim` is on the list of the brain it belongs to,
 * also before its first save. Another brain's server notes since when it has the queue. `signal`: the lock is gone.
 */
export async function claimQueue(queue: MessageQueue, sources: SourcesMade, signal?: AbortSignal): Promise<void> {
  const write = (change: () => void) => whenFree(() => { if (!signal?.aborted) queue.tx(change); });
  const claim = queue.get('claim') ?? queue.get('source');
  if (claim !== null && !await sources.has(claim)) {
    const taken = takenOf(queue);
    if (taken && await sources.has(taken.by)) return;
    const now: Taken = { at: Date.now(), by: randomUUID() };
    await sources.add(now.by);
    await write(() => queue.set('taken', JSON.stringify(now)));
    return;
  }
  const made = claim ?? randomUUID();
  if (claim === null) await sources.add(made);
  await write(() => { queue.set('claim', made); queue.set('taken', null); });
}

/** The source of a queue's account, made or brought up to date. */
export async function messageSource(store: CollectorStore, queue: MessageQueue, account: string, brain: { name: string; sources: SourcesMade; signal?: AbortSignal }, chosen: CollectorSettings): Promise<CollectorSource> {
  const { app, connection } = queue;
  const wanted = accountIn(app, account);
  const known = (await store.sources(app)).find(source => source.account.id === wanted.id);
  const settings = { ...chosen, connection, brain: brainMark(brain.name), off: !isOn(queue), made: known?.settings.made ?? randomUUID() };
  const open = (sourceId?: string, name?: string) => store.openSource({ account: wanted, ownerOnly: true, ...(sourceId ? { sourceId } : {}), ...(name ? { name } : {}), settings });
  const source = known ?? await open(connection.replace(':', '-'), `${NAMES[app]} ${wanted.label}`).catch(() => open());
  const made = String(source.settings.made);
  // A brain that has no position for a source it had already has lost it (save.ts).
  const first = known ? null : '1';
  const before = queue.get('source');
  if (before !== made) {
    // What was in a source the owner removed is not put into the new one. Another brain, or this one from before the link,
    // gets what arrives from now on, because other people may read there, and the rest only if its owner says so.
    const removed = before !== null && await brain.sources.has(before);
    const claim = queue.get('claim') ?? before;
    const moved = claim !== null && !removed && !await brain.sources.has(claim);
    await brain.sources.add(made);
    await whenFree(() => queue.tx(() => {
      brain.signal?.throwIfAborted();
      if (removed) queue.beginAnew();
      if (moved) queue.moveOn(takenOf(queue)?.at ?? Date.now(), typeof chosen.pages_from === 'string' ? chosen.pages_from : null);
      if (moved || claim === null) queue.set('claim', made);
      queue.set('taken', null);
      queue.set('source', made);
    }));
  }
  if (queue.get('first_save') !== first) await whenFree(() => { brain.signal?.throwIfAborted(); queue.set('first_save', first); });
  return isDeepStrictEqual(source.settings, { ...settings, made }) ? source : store.configure(source, { ...settings, made });
}

/** Saves what the server on this machine has received, for a `gbrain sync` while that server doesn't run. */
export const messageCollector = (app: MessageApp, root?: string): Collector => ({
  service: app,
  rereads: false,
  async collect(run) {
    for (const connection of connectionsHere(app, root)) {
      const queue = openQueue(connection, root, SERVER_WAITS_MS);
      try {
        const account = queue.get('account');
        const brain = queue.get('brain');
        if (!account || !brain || accountIn(app, account).id !== run.source.account.id || brainMark(brain) !== run.source.settings.brain || queue.get('source') !== run.source.settings.made) continue;
        // Only a server makes a source; this file may be from while it did.
        await whenFree(() => queue.set('first_save', null));
        await saveWaiting(queue, run, saveOptionsOf(run.source.settings));
        return;
      } finally { queue.close(); }
    }
  },
});

/** The brain's name for the chat apps' files, made the first time. It moves along when the brain is copied to another database. */
export async function messagesBrain(engine: BrainEngine): Promise<string> {
  const saved = await engine.getConfig(MESSAGES_BRAIN_KEY);
  if (saved?.trim()) return saved.trim();
  await engine.insertConfigIfAbsent(MESSAGES_BRAIN_KEY, randomUUID());
  return (await engine.getConfig(MESSAGES_BRAIN_KEY))!.trim();
}

/** The config key for the groups an app saves: `joined`, the ones the owner has written in, or `all`. */
export const messageGroupsKey = (app: MessageApp): string => `messages.${app}.groups`;
/** WhatsApp groups are often large and only read, so they wait until the owner takes part. */
const GROUPS: Readonly<Record<MessageApp, 'joined' | 'all'>> = { whatsapp: 'joined', signal: 'all', imessage: 'all' };

export const messagePagesFromKey = (app: MessageApp): string => `messages.${app}.pages_from`;
/** `later`, or a time with its zone; null for anything else. */
export function pagesFrom(text: string): string | null {
  const value = text.trim();
  if (value === 'later') return value;
  return /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}
const PAGES_FROM_FORM = 'must be "later" or a time with its zone, such as 2027-01-09T18:00:00Z';
/** Why `gbrain config set` refuses this value; null for a good one. */
export const pagesFromRefusal = (key: string, text: string): string | null => (pagesFrom(text) === null ? `${key} ${PAGES_FROM_FORM}; nothing was saved. To put every message on a page: gbrain config unset ${key}` : null);

/** What the owner chose, and the time zone the pages are split into days by. A choice that can't be read stops the saving. */
export async function messageSettings(engine: BrainEngine, app: MessageApp): Promise<CollectorSettings> {
  const zone = (await engine.getConfig('brain.timezone'))?.trim();
  const key = messagePagesFromKey(app);
  const from = await engine.getConfig(key);
  const since = from?.trim() ? pagesFrom(from) : null;
  if (from?.trim() && since === null) throw new Error(`${key} ${PAGES_FROM_FORM}. Until then no message goes onto a page; all of them are kept.`);
  return { pages_from: since, groups: (await engine.getConfig(messageGroupsKey(app)))?.trim() || GROUPS[app],
    timezone: zone && isValidTimeZone(zone) ? zone : Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' };
}

export const connectionName = (connection: Connection): string => {
  const name = connection.split(':')[1];
  return `${NAMES[appOf(connection)]}${name ? ` (${name})` : ''}`;
};
