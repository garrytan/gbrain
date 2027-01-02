/** What `google/<source>.json`, beside a brain of the opt-in rust-next engine, has of a Google source: its settings and how far it has read. */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseGoogleSourceConfig } from '../google/source-config.ts';
import type { GoogleService, GoogleSourceConfig, GoogleSourceState, LaterIds } from '../google/types.ts';
import { FACTS_FENCE_BEGIN } from '../facts-fence.ts';
import { serializeMarkdown } from '../markdown.ts';
import { opError } from '../ops/contract.ts';
import { TAKES_FENCE_BEGIN } from '../takes-fence.ts';

/** `t:` a thread, `c:` a contact, `e:` an event, each with Google's own id. */
export interface Waiting { k: string; tries?: number; at?: number; why?: string; /** Google's list didn't name it, so it goes if it can't be fetched either. */ unlisted?: true }
export interface GoogleSettings {
  /** As the other engines keep them in the source: `g_account`, `g_services`, and so on. */
  config: Record<string, unknown>;
  /** Codes and passwords in mail aren't saved. */
  redact_credentials?: boolean;
  gmail?: { history: string; since: number; read: number };
  contacts?: { token: string | null; fields: string; groups?: Record<string, string>; /** As `contact_ids` in the other engines. */ ids?: LaterIds };
  /** `since`: how far back it was listed. */
  calendar?: { token: string | null; id: string; since: number; horizon?: number };
  /** Those whose pages have to be compared with a complete list again, because too many would have gone. */
  again?: GoogleService[];
  waiting?: Waiting[];
  /** Each contact of a moved brain has its own page, and not one that somebody wrote about it. Earlier versions could take that. */
  own_pages?: true;
  /** And each page of an item is one that Google's text made. */
  made_pages?: true;
  last?: GoogleRun;
  /** When a run last ended without an error. */
  good?: string;
}
export interface GoogleRun { at: string; saved: number; deleted: number; waiting: number; failing: Array<{ item: string; why: string }>; errors: Record<string, string>; notes: string[] }

/** What a run says of a service that wanted no more requests. */
export const GOOGLE_LIMIT = 'Google takes no more requests for now. The rest is read next time.';

/** What a copy of another brain has of how far it had read. */
export type GoogleSoFar = Partial<Pick<GoogleSourceState, 'gmail_history_id' | 'gmail_backfill_done' | 'gmail_backfill_cutoff_ms' | 'gmail_newest_ms' | 'gmail_pending_thread_ids' | 'calendar_sync_token' | 'calendar_id'
  | 'calendar_horizon_ms' | 'contacts_sync_token' | 'contacts_person_fields' | 'contact_groups' | 'contact_ids'>> & { gmail_gap_open: boolean; contacts_relisting: boolean; /** As its holds name them. */ failing: string[]; redact: boolean };
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
/** By what a page is known that was purged before purges noted its item: its name, or the end of it, which is the hash of the item's id. */
export function purgedNames(slug: string): string[] {
  const end = /-([0-9a-f]{8})[0-9a-f]{0,2}$/.exec(slug)?.[1];
  return [`page:${sha256(slug)}`, ...(end ? [`page:${sha256(`${slug.split('/')[0]}/*-${end}`)}`] : [])];
}
/** The same for an item, whose page would be `slug`, with the note that purges make now (`purgedItemMarks`). */
export const purgedItem = (key: string, id: string, slug: string): string[] => [`item:${sha256(JSON.stringify({ [key]: id }))}`, `page:${sha256(slug)}`, `page:${sha256(`${slug.split('/')[0]}/*-${sha256(id).slice(0, 8)}`)}`, purgedBeside(slug, id)];
/** The same for a contact's page that was purged while another page named the contact, which that purge took for the contact's. */
export const purgedBeside = (slug: string, id: string) => `page:${sha256(`${slug}\n${id}`)}`;

export const ID_KEY = { t: 'thread_id', c: 'google_contact_id', e: 'event_id' } as const;
interface SavedItem { k: string; slug: string; revision: string; gone?: true; left?: true; named?: true }
/** What was saved, the last line for each item. */
export function savedItems<T extends SavedItem = SavedItem>(dir: string, source: string): { all: Map<string, T>; lines: number } {
  const file = join(dir, 'google', `${source}.items`), all = new Map<string, T>();
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  // A line that a crash cut short is one whose page is read again.
  for (const line of lines) try { const item = JSON.parse(line) as T; all.set(item.k, item); } catch (e) { if (!(e instanceof SyntaxError)) throw e; }
  return { all, lines: lines.length };
}
/** For the way back. `contacts`: the page of each contact, and whether it is still written from Google; one that isn't can be deleted, and is the contact's as long as it is. `written`: the hash of the text that each page had when it was last written from Google, by its name; nobody has changed one that still has it. `marks`: what a purge of each item leaves in the old brain. */
export function broughtByGoogle(dir: string, source: string): { written: Map<string, string>; marks: Array<{ slug: string; mark: string }>; contacts: Array<{ slug: string; id: string; isWritten: boolean }> } {
  const items = [...savedItems(dir, source).all.values()], mine = items.filter(i => !i.named);
  const there = mine.filter(i => !i.gone && !i.left);
  return {
    // Until the first sync of this version somebody's own page can be among them.
    contacts: !googleSettings(dir, source)?.made_pages ? [] : mine.filter(i => i.slug && i.k.startsWith('c:')).map(i => ({ slug: i.slug, id: i.k.slice(2), isWritten: !i.gone && !i.left })),
    written: new Map(there.filter(i => i.revision).map(i => [i.slug, i.revision])),
    marks: items.map(({ k, slug }) => { const mark = purgedItem(ID_KEY[k[0] as 't'], k.slice(2), slug)[0]!; return { slug: slug || mark, mark }; }),
  };
}

export const googleSettingsFile = (dir: string, source: string) => join(dir, 'google', `${source}.json`);
export function googleSettings(dir: string, source: string): GoogleSettings | null {
  const file = googleSettingsFile(dir, source);
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')) as GoogleSettings; } catch { throw opError('config_error', `${file} can't be read, so nothing was taken from Google for ${source}.`, 'Correct it. To read everything again, keep only its config.'); }
}

/** What a source with these settings needs and this engine doesn't have yet. Without it mail would be saved that the owner wants kept out or private. */
export const lacksHere = (cfg: Pick<GoogleSourceConfig, 'access' | 'ingestTiers' | 'privateSendersFile'>): string =>
  [...(cfg.access === 'gbrainio' ? ['access through gbrain.io'] : []), ...(cfg.ingestTiers ? ['ingest tiers'] : []), ...(cfg.privateSendersFile ? ['a list of private senders'] : [])].join(' and ');
/** The settings of a source in the brain that was moved, as its row has them. */
export const configThere = (config: unknown) => (typeof config === 'string' ? JSON.parse(config) : config ?? {}) as Record<string, unknown>;
/** What to do about a moved source that `gbrain sources add` refuses. */
export const refusedHere = (id: string, lacks: string) =>
  `it gets no new mail, contacts or events here, because the rust-next engine doesn't have ${lacks} yet. Its pages stay. gbrain engine back takes you back to the old brain, which reads it again. gbrain sources archive ${id} ends this reminder and hides its pages from search`;

/** Google sources that came with a moved brain (`moved_from.google` in config.json) and that nobody has added yet, each with what to do. */
export const notAddedYet = (config: object, dir: string, sources: Array<{ id: string; archived: boolean }>): Array<{ id: string; says: string }> =>
  ((config as { moved_from?: { google?: string[] } }).moved_from?.google ?? []).filter(id => sources.some(s => s.id === id && !s.archived) && !existsSync(googleSettingsFile(dir, id)))
    .map(id => ({ id, says: `it gets no new mail, contacts or events until you run gbrain sources add ${id} --kind google` }));

/** Each Google source with its account, for `gbrain google status`. */
export const linkedGoogle = (dir: string) => (existsSync(join(dir, 'google')) ? readdirSync(join(dir, 'google')) : []).filter(f => f.endsWith('.json')).sort().map(f => {
  const id = f.slice(0, -5), { account, services } = parseGoogleSourceConfig(googleSettings(dir, id)!.config, '');
  return { id, account, services };
});

/** A page that was deleted in the old brain of a copied one, with its `text`: it has no file here, so it can't be opened or restored. */
export interface DeletedThere { type: string; title: string; text?: { frontmatter: Record<string, unknown>; compiled_truth: string; timeline: string; tags: string[] | null } }
/** What it is saved again with. Its tables can have rows that others don't get, so with one it comes back for the owner alone. */
export function textOfDeleted({ type, title, text }: DeletedThere): string | undefined {
  if (!text) return undefined;
  const isOwners = [FACTS_FENCE_BEGIN, TAKES_FENCE_BEGIN].some(table => `${text.compiled_truth}${text.timeline}`.includes(table));
  return serializeMarkdown({ ...text.frontmatter, ...(isOwners ? { visibility: 'private' } : {}) }, text.compiled_truth, text.timeline, { type, title, tags: (text.tags ?? []).map(row => (JSON.parse(row) as { tag: string }).tag) });
}
