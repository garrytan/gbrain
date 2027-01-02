/** A brain in memory and the way a server saves a queue into it, for the message tests. */
import { MemoryCollectorStore, type MemoryPage } from '../../src/core/connectors/saving-memory.ts';
import type { CollectorRun, CollectorSource, CollectorStore } from '../../src/core/connectors/saving.ts';
import type { MessageQueue } from '../../src/core/messages/queue.ts';
import { saveOptionsOf, saveWaiting, type SaveOptions, type SaveResult } from '../../src/core/messages/save.ts';
import { messageSource, type SourcesMade } from '../../src/core/messages/source.ts';
import type { ChatMessage } from '../../src/core/messages/types.ts';

let n = 0;
const T0 = Date.parse('2026-12-20T18:00:00Z');
/** A made-up message; each is a second later than the one before. */
export const message = (over: Partial<ChatMessage> = {}): ChatMessage => ({ key: `k${++n}`, chat: 'chat-a@example', chatName: 'Alice Example', group: false,
  sentAt: new Date(T0 + n * 1000).toISOString(), direction: 'in', sender: '15550001111@example', senderName: 'Alice Example', senderSaved: true, text: `message ${n}`, attachments: [], ...over });

export type Fail = 'before' | 'after' | 'refused' | null;
type Options = Partial<SaveOptions> & { account?: string };

const made = new WeakMap<CollectorStore, Set<string>>();
/** The brain's list of its sources, one for each store. */
export function sourcesMade(store: CollectorStore): SourcesMade {
  const list = made.get(store) ?? new Set<string>();
  made.set(store, list);
  return { has: async id => list.has(id), add: async id => void list.add(id) };
}

/** One save as the server does it. */
export async function saveInto(store: CollectorStore, queue: MessageQueue, { account = '15550009999', timezone = 'UTC', allGroups, pagesFrom = null, now }: Options = {}, wrap = (run: CollectorRun): CollectorRun => run): Promise<SaveResult & { source: CollectorSource }> {
  const source = await messageSource(store, queue, account, { name: 'brain-a', sources: sourcesMade(store) }, { timezone, groups: allGroups ? 'all' : 'joined', pages_from: pagesFrom });
  let result: SaveResult | null = null;
  const { stopped } = await store.withAccount(source, async run => { result = await saveWaiting(queue, wrap(run), { ...saveOptionsOf(source.settings), ...(now ? { now } : {}) }); });
  if (stopped) throw new Error(stopped.message);
  return { ...result!, source };
}

export function memoryBrain() {
  const store = new MemoryCollectorStore();
  let fail: ((item: string) => Fail) | null = null;
  let source: CollectorSource | null = null;
  const failing = (run: CollectorRun): CollectorRun => ({ ...run, addText: async addition => {
    const how = fail?.(addition.item) ?? null;
    if (how === 'before') throw new Error('the database does not answer');
    if (how === 'refused') return { status: 'refused', code: 'made_up', message: 'the brain does not take this page' };
    const added = await run.addText(addition);
    if (how === 'after') throw new Error('the answer was lost');
    return added;
  } });
  const pages = (): MemoryPage[] => (source ? store.pages(source) : []);
  return {
    store,
    get source() { return source!; },
    failWith: (f: typeof fail) => { fail = f; },
    async save(queue: MessageQueue, options: Options = {}): Promise<SaveResult> {
      const { source: into, ...result } = await saveInto(store, queue, options, failing);
      source = into;
      return result;
    },
    pages,
    text: () => pages().map(page => page.markdown).join('\n'),
    /** The owner writes on a page. */
    write: (item: string, markdown: (before: string) => string) => store.withAccount(source!, async run => { const page = pages().find(p => p.item === item)!; await run.savePage({ ...page, path: `${page.slug}.md`, markdown: markdown(page.markdown) }); }),
    delete: (item: string) => store.withAccount(source!, async run => { await run.deletePage(item, 'service_deleted'); }),
  };
}

export const times = (text: string, part: string): number => text.split(part).length - 1;

/** A change to a source is refused while the brain still does what follows a save; then it has to be asked for again. */
export const onceSettled = async (change: () => Promise<unknown>): Promise<void> => {
  for (let tries = 0; ; tries++) try { await change(); return; } catch (error) {
    if (tries === 100 || (error as { code?: string }).code !== 'recovery_required') throw error;
    await Bun.sleep(50);
  }
};
