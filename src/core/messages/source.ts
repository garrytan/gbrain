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

/** The source of a queue's account, made or brought up to date. */
export async function messageSource(store: CollectorStore, queue: MessageQueue, account: string, brain: { name: string; sources: SourcesMade }, chosen: CollectorSettings): Promise<CollectorSource> {
  const { app, connection } = queue;
  const wanted = accountIn(app, account);
  const known = (await store.sources(app)).find(source => source.account.id === wanted.id);
  const settings = { ...chosen, connection, brain: brainMark(brain.name), off: !isOn(queue), made: known?.settings.made ?? randomUUID() };
  const open = (sourceId?: string, name?: string) => store.openSource({ account: wanted, ownerOnly: true, ...(sourceId ? { sourceId } : {}), ...(name ? { name } : {}), settings });
  const source = known ?? await open(connection.replace(':', '-'), `${NAMES[app]} ${wanted.label}`).catch(() => open());
  const made = String(source.settings.made);
  const before = queue.get('source');
  if (before !== made) {
    // What was in a source the owner removed is not put into the new one. A brain that never had it is another one, or
    // older than it, and gets everything.
    const removed = before !== null && await brain.sources.has(before);
    await brain.sources.add(made);
    await whenFree(() => queue.tx(() => { if (removed) queue.beginAnew(); queue.set('source', made); }));
  }
  return isDeepStrictEqual(source.settings, { ...settings, made }) ? source : store.configure(source, { ...settings, made });
}

/** Saves what the server on this machine has received, for a `gbrain sync` while that server doesn't run. */
export const messageCollector = (app: MessageApp, root?: string): Collector => ({
  service: app,
  async collect(run) {
    for (const connection of connectionsHere(app, root)) {
      const queue = openQueue(connection, root, SERVER_WAITS_MS);
      try {
        const account = queue.get('account');
        const brain = queue.get('brain');
        if (!account || !brain || accountIn(app, account).id !== run.source.account.id || brainMark(brain) !== run.source.settings.brain || queue.get('source') !== run.source.settings.made) continue;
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
