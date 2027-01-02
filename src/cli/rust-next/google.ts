/**
 * Gmail, contacts and calendar on the opt-in rust-next engine: a page for each thread, person and event, kept up to date by `gbrain sync`. Reading
 * from Google and the pages' text are the other engines'. Beside the brain stand two files for each source: `google/<source>.json`, its settings and how
 * far it has read, and `google/<source>.items`, a line for each saved page, so one that nobody has changed is written without reading it.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultGoogleAddTuning, parseGoogleAddFlag, preflightGoogleAccess } from '../../commands/sources-google-flags.ts';
import { atomicWriteFileSync } from '../../core/atomic-write.ts';
import { writeJsonDocument } from '../../core/cli-force-exit.ts';
import type { GBrainConfig } from '../../core/config.ts';
import { endsInHashOf, forgetTextOfPurged, KEPT_CONTACT_PAGES, keptContactPage, madeFor, madeForItem, markOfItem, LABELS, withLabels, withLabelsOfAll } from '../../core/connectors/owner-labels.ts';
import { FACTS_FENCE_BEGIN } from '../../core/facts-fence.ts';
import { TAKES_FENCE_BEGIN } from '../../core/takes-fence.ts';
import { CredentialError } from '../../core/creds/errors.ts';
import { GoogleTokenProvider } from '../../core/creds/providers/google.ts';
import { credentialId, openVault } from '../../core/creds/vault.ts';
import { gitChildEnv } from '../../core/git-env.ts';
import { CommandAccessProvider, EnvAccessProvider } from '../../core/google/access.ts';
import { CALENDAR_HORIZON_DAYS, CalendarSyncWindow, planCalendarPage, staleCalendarPages } from '../../core/google/calendar-window.ts';
import { redactThreadBodies } from '../../core/google/gmail-redact.ts';
import { idAtGoogle, type Standing, withFirstIds } from '../../core/google/contact-ids.ts';
import { CalendarClient, calendarUnreadableStatus, CONTACT_PERSON_FIELDS, GmailClient, GoogleCursorExpiredError, GoogleSyncTokenRejectedError, PeopleClient } from '../../core/google/google-clients.ts';
import { calendarRelPath, personSlugFromContact, renderCalendarEventPage, renderPersonPage, renderThreadPage } from '../../core/google/google-render.ts';
import { ownTextBeside, withOwnTextSection } from '../../core/google/own-text.ts';
import { googleTuningConfig, parseGoogleSourceConfig } from '../../core/google/source-config.ts';
import { isUsageLimit } from '../../core/google/sweep-shared.ts';
import { ALL_GOOGLE_SERVICES, type CalendarEventData, type ContactData, type GoogleService, type GoogleSourceConfig } from '../../core/google/types.ts';
import { classifyItemFailure } from '../../core/item-failure.ts';
import { parseMarkdown, serializeMarkdown } from '../../core/markdown.ts';
import { OperationError, opError } from '../../core/ops/contract.ts';
import { acquirePageLock } from '../../core/page-lock.ts';
import { CONNECTOR_AUTHOR_PREFIX } from '../../core/persistence/content-author-schema.ts';
import { GOOGLE_LIMIT, configThere, googleSettings, googleSettingsFile, ID_KEY, lacksHere, purgedItem, savedItems, type GoogleRun, type GoogleSettings, type GoogleSoFar, type Waiting } from '../../core/rust-next/google-settings.ts';
import { rustNextRefusal } from '../../core/rust-next/refusal.ts';
import { execFileSync } from '../../core/spawn.ts';
import { massReconcileAllowed } from '../../core/sync-reconcile.ts';
import { ask, type RustNextConfig } from './client.ts';
import { runRustNextCommand } from './save.ts';
import { newSource, read, usage, validId } from './sources.ts';

const DAY = 86_400_000;
/** So many threads are fetched at a time. */
const AT_ONCE = 8;
/** After so many failures an item is tried once a day. */
const TRIES = 5;
const MOST_DELETED = 200;

interface Item {
  k: string; slug: string; revision: string;
  /** The last message of a thread, or the start of an event. */
  date?: string;
  /** The calendar of an event. */
  cal?: string;
  /** The page has something that isn't Google's, so it's read before it's written. */
  own?: true;
  /** We deleted the page, and it comes back with its item. */
  gone?: true;
  /** Somebody else deleted it, and it stays so. */
  left?: true;
  /** The page came with a brain that was moved here, and we haven't written it yet. */
  old?: true;
  /** An earlier version took this page for the item's. It's somebody's own: nothing is written on it or deleted, and the item gets a page with its next news. */
  named?: true;
  /** Until now its news went to another page, whose limits this one takes over with the next. */
  aside?: true;
}
/** A page of a moved brain that names an item, and what the old one knew of it. */
interface OldPage {
  slug: string; type: string; title: string; deleted: boolean; fields: Record<string, unknown>;
  was: { write_origin: { channel?: string } | null; content_author: string | null; content_author_hash: string | null; content_hash: string | null; deleted_at: string | null; version_history_gap_at: string | null } | null;
  /** A service wrote it once, whoever has changed it since. */
  was_service: boolean;
  /** For each field that names an item, the oldest record of the page that names the same one. */
  first: Record<string, { channel: string | null; header: string[]; lead: string }>;
  as_copied?: boolean; versions?: number; last?: { title: string; frontmatter: Record<string, unknown>; compiled_truth: string } | null;
  /** Of one that was deleted in the old brain: it has no file, so it can't be opened or restored here. */
  text?: { frontmatter: Record<string, unknown>; compiled_truth: string; timeline: string; tags: string[] | null };
}
/** A page that names an item. `sure`: it was made for it. `own`: or it may be, and no other page of the item surely was. */
interface Naming { own: boolean; sure: boolean; isPrivate: boolean; deleted: boolean }
/** What SQL asks there with `connectorOriginSql` and `connectorTextSql`: a connector wrote the page last, and the page's text is a connector's. */
const byGoogle = ({ was }: OldPage) => !!was?.write_origin?.channel?.startsWith(CONNECTOR_AUTHOR_PREFIX) && !was.write_origin.channel.includes('receipts');
const hasOnlyGoogles = (p: OldPage) => !!p.was?.content_author?.startsWith(CONNECTOR_AUTHOR_PREFIX) && p.was.content_author_hash === p.was.content_hash || !p.was?.deleted_at && byGoogle(p);
function keep(dir: string, source: string, settings: GoogleSettings) {
  mkdirSync(join(dir, 'google'), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(googleSettingsFile(dir, source), `${JSON.stringify(settings, null, 1)}\n`, { mode: 0o600 });
}

/** What was saved, the last line for each item. */
function openItems(dir: string, source: string) {
  const file = join(dir, 'google', `${source}.items`);
  const { all, lines } = savedItems<Item>(dir, source);
  if (lines > 2 * all.size) atomicWriteFileSync(file, [...all.values()].map(i => `${JSON.stringify(i)}\n`).join(''), { mode: 0o600 });
  return {
    all,
    set(item: Item) {
      all.set(item.k, item);
      appendFileSync(file, `${JSON.stringify(item)}\n`, { mode: 0o600 });
    },
  };
}

const slugOf = (path: string) => path.replace(/\.md$/, '');
interface Page { slug: string; content: string; revision: string; deleted?: boolean }

/** The pages of one source, as Google's items have them. */
async function pagesOf(gbrain: GBrainConfig, config: RustNextConfig, dir: string, source: string, root: string | undefined, ran: GoogleRun, settings: GoogleSettings) {
  const isLost = !existsSync(join(dir, 'google', `${source}.items`));
  const items = openItems(dir, source);
  // Everything else is found by its page. One that was deleted before the brain was moved has none, and its note and private mark come back with it.
  const found = new Map<string, Item>();
  let here: ReturnType<typeof pagesHere> | undefined;
  const all = () => here ??= pagesHere(config, source, settings);
  if (isLost) {
    for (const item of (await all()).items) if (item.gone || item.left) items.set(item); else if (item.k.startsWith('c:')) found.set(item.k, item);
  }
  // Earlier versions chose the pages of items otherwise. Each gets its own, once, with what Google says now.
  if (!isLost && !(settings.own_pages && settings.made_pages)) {
    const { items: now, naming } = await all(), owns = new Map(now.map(item => [item.k, item]));
    for (const [k, item] of owns) if (k.startsWith('c:') && !items.all.has(k)) items.set(item);
    for (const ours of [...items.all.values()]) {
      const is = naming.get(`${ours.k} ${ours.slug}`), item = owns.get(ours.k), isPrivate = naming.get(ours.k)?.isPrivate;
      // One whose page was purged, moved away or no longer names it stays without one, and one whose own page was deleted stays where it is.
      if (!is || ours.left && is.own) continue;
      if (is.own && !(ours.k.startsWith('c:') && item && !item.gone && !item.left && item.slug !== ours.slug && isPrivate && !is.isPrivate && !is.deleted && !ours.gone)) continue;
      items.set(item ? { ...item, aside: true } : { ...ours, named: true });
      if (!item && (ours.gone || ours.left)) continue;
      settings.waiting = [...(settings.waiting ?? []).filter(w => w.k !== ours.k), { k: ours.k }];
      if (!ours.old) ran.notes.push(`What Google says about ${ours.k.startsWith('c:') ? 'a contact' : 'an item'} went to ${ours.slug}, and goes to its own page from now on. What was written on ${ours.slug} stays there: read it, and take out what doesn't belong there.`);
    }
  }
  settings.own_pages = settings.made_pages = true;
  const run = (name: string, params: Record<string, unknown>) => runRustNextCommand(gbrain, { local: true }, { program: 'gbrain', source }, name, { ...params, source_id: source }) as Promise<Record<string, unknown>>;
  async function get(slug: string): Promise<Page | null> {
    try { return await run('get_page', { slug, include_content: true, include_deleted: true }) as unknown as Page; } catch (e) {
      if (e instanceof OperationError && ['page_not_found', 'not_found'].includes(e.code)) return null;
      throw e;
    }
  }
  const put = async (slug: string, content: string, expected_revision?: string) => (await run('put_page', { slug, content, reason: 'From Google', ...(expected_revision ? { expected_revision } : {}) })).revision as string;
  /** Nobody's page has this name now: the one that had it was renamed, or somebody's own and deleted. */
  const isFree = (page: Page, slug: string) => page.slug !== slug || !!page.deleted && !Object.values(ID_KEY).some(key => parseMarkdown(page.content).frontmatter[key]);
  const isOf = (page: Page, k: string) => parseMarkdown(page.content).frontmatter[ID_KEY[k[0] as 't']] === k.slice(2);

  /** What we last wrote to a page that somebody has changed since, from Git. A private page isn't there. */
  function lastRender(slug: string, revision: string): string | null {
    if (!root) return null;
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: gitChildEnv({}), maxBuffer: 1 << 28 });
    try {
      for (const commit of git('rev-list', '-n', '50', 'HEAD', '--', `${slug}.md`).split('\n').filter(Boolean)) {
        let text: string;
        try { text = git('show', `${commit}:${slug}.md`); } catch { continue; }
        if (new Bun.CryptoHasher('sha256').update(text).digest('hex') === revision) return text;
      }
    } catch { /* a folder Git can't read has no older text: the new one is compared with */ }
    return null;
  }

  /** What Google's text was on a page of a moved brain: the page itself, another one, or nobody knows. And what one said that was deleted there. */
  async function ofOldBrain(slug: string): Promise<{ last: 'page' | { sure: boolean; text: ReturnType<typeof parseMarkdown> } | null; deleted?: string }> {
    const { pages } = (await ask(config, { op: 'filled', source, of: Object.values(ID_KEY), slug })).filled as { pages: OldPage[] };
    const page = pages.find(p => !p.deleted) ?? pages.find(p => p.text) ?? pages[0];
    // Its tables can have rows that others don't get, so with one it comes back for the owner alone.
    const isOwners = [FACTS_FENCE_BEGIN, TAKES_FENCE_BEGIN].some(table => page?.text && `${page.text.compiled_truth}${page.text.timeline}`.includes(table));
    const deleted = page?.text && serializeMarkdown({ ...page.text.frontmatter, ...(isOwners ? { visibility: 'private' } : {}) }, page.text.compiled_truth, page.text.timeline,
      { type: page.type, title: page.title, tags: (page.text.tags ?? []).map(row => (JSON.parse(row) as { tag: string }).tag) });
    // The old brain noted no writer at first. Without an older version nobody has written on such a page.
    if (page?.as_copied && (hasOnlyGoogles(page) || page.was && !page.was.write_origin && !page.was.version_history_gap_at && page.versions === 0)) return { last: 'page', deleted };
    return { last: page?.last ? { sure: true, text: page.last as ReturnType<typeof parseMarkdown> } : null, deleted };
  }
  /** `byName`: also by a purge that noted no item, which another one of that name can't be told from. */
  const werePurged = async (k: string, slug: string, byName = true) => ((await ask(config, { op: 'purged', source, hashes: purgedItem(ID_KEY[k[0] as 't'], k.slice(2), slug).slice(0, byName ? undefined : 1) })).purged as boolean[]).includes(true);

  /** The new text with everything on the page that isn't Google's, or null if nobody can tell what that is. The engine keeps the tables of facts and takes itself. */
  function withTheirs(page: Page, render: string, ours: Item | undefined, ofOld: { sure: boolean; text: ReturnType<typeof parseMarkdown> } | null): { content: string; own: boolean } | null {
    const labelled = withLabels(render, parseMarkdown(page.content).frontmatter);
    const [was, is] = [parseMarkdown(page.content), parseMarkdown(labelled)];
    const text = page.revision !== ours?.revision && ours && !ours.old ? lastRender(page.slug, ours.revision) : null;
    const before = text === null ? ofOld : { sure: true, text: parseMarkdown(text) };
    // A line there can be of a message that is gone now, or yours.
    const ids = (of: typeof was) => [of.frontmatter.message_ids].flat().filter(Boolean);
    if (page.revision !== ours?.revision && before === null && ids(was).some(id => !ids(is).includes(id))) return null;
    const own = ownTextBeside(was, is, page.revision === ours?.revision ? 'page' : before);
    const tags = [...new Set([...is.tags, ...was.tags])];
    if (own.length === 0 && !was.timeline && tags.length === is.tags.length) return { content: labelled, own: labelled !== render };
    return { content: serializeMarkdown(is.frontmatter, withOwnTextSection(is.compiled_truth, own), was.timeline, { type: is.type, title: is.title, tags }), own: true };
  }

  /** A page that an item gets anew is as closed as every live page that names the item. */
  const asClosed = async (k: string, render: string) => withLabelsOfAll(render, (await all()).live.get(k) ?? []);
  const itemsPage = (k: string) => { const ours = items.all.get(k); return ours?.named ? undefined : ours; };
  return {
    ours: itemsPage,
    isKnown: (k: string) => !!itemsPage(k) || found.has(k),
    async standing(k: string): Promise<Standing> {
      const ours = itemsPage(k) ?? found.get(k), page = ours?.slug && !ours.gone && !ours.left ? await get(ours.slug) : null;
      if (page && !page.deleted) return parseMarkdown(page.content).frontmatter.visibility === 'private' ? 3 : 2;
      return ours || await werePurged(k, '', false) ? 1 : 0;
    },
    get,
    isOf,
    isFree,
    /** Whether this page, which names the item, was made for it. */
    isMadeFor: async (k: string, slug: string) => !!(await all()).naming.get(`${k} ${slug}`)?.sure,
    async save(k: string, wanted: string, render: string, date?: string, cal?: string) {
      let ours = itemsPage(k);
      if (ours?.left) return;
      const slug = (ours ?? found.get(k))?.slug ?? wanted;
      const done = (revision: string, more: Partial<Item> = {}) => { items.set({ k, slug, revision, ...(date ? { date } : {}), ...(cal ? { cal } : {}), ...more }); if (revision !== ours?.revision || ours.gone) ran.saved++; };
      // One that this file doesn't know is looked for first: it may have been deleted before the file was made.
      let page = ours ? null : await get(slug);
      if (page && isFree(page, slug)) page = null;
      if (!ours && await werePurged(k, wanted, !page)) {
        items.set({ k, slug: '', revision: '', left: true });
        // Not which one: its name can say what was in it.
        const stay = 'What was purged stays out, though Google still has it.';
        if (!ran.notes.includes(stay)) ran.notes.push(stay);
        return;
      }
      const google = render;
      if (ours ? ours.aside : !page) render = await asClosed(k, render);
      const more: Partial<Item> = render === google ? {} : { own: true };
      if (ours ? !ours.gone && !ours.left && !ours.own && !ours.old : !page) try { done(await put(slug, render, ours?.revision), more); return; } catch (e) {
        // Somebody has changed or deleted it.
        if (!(e instanceof OperationError) || classifyItemFailure(e).scope === 'run') throw e;
      }
      page ??= await get(slug);
      if (!ours && page && isFree(page, slug)) page = null;
      const { last: ofOld, deleted } = ours?.old ? await ofOldBrain(slug) : { last: null, deleted: undefined };
      if (!page && ours?.gone && deleted !== undefined && !await werePurged(k, slug)) {
        // As it was first: the engine keeps its tables when the new text comes.
        await put(slug, deleted);
        page = await get(slug);
      }
      if (ours && page && ofOld === 'page') ours = { ...ours, revision: page.revision };
      if (page?.deleted && ours?.gone) { await run('restore_page', { slug }); page = await get(slug); }
      if (!page) {
        // One that was here was purged, also after we had deleted it.
        if (ours) items.set({ ...ours, left: true }); else done(await put(slug, render), more);
        return;
      }
      if (page.deleted) { items.set({ k, slug, revision: page.revision, left: true }); return; }
      if (!isOf(page, k)) { ran.notes.push(`${page.slug} is a page of your own, so nothing from Google was written there.`); return; }
      const text = withTheirs(page, render, ours, ofOld === 'page' ? null : ofOld);
      if (!text) { ran.notes.push(`${page.slug} stays as it is: a message of it is gone from Gmail, somebody changed the page, and what was changed can't be told from that message.`); return; }
      const { content, own } = text;
      done(content.trim() === page.content.trim() ? page.revision : await put(page.slug, content, page.revision), own ? { own } : more);
    },
    async remove(k: string) {
      const ours = itemsPage(k);
      if (!ours || ours.gone || ours.left) return;
      const page = await get(ours.slug);
      if (!page || page.deleted) { items.set({ ...ours, left: true }); return; }
      if (!isOf(page, k)) return;
      const { old, ...known } = ours;
      const { last } = old ? await ofOldBrain(ours.slug) : { last: null };
      const next: Item = last === 'page' ? { ...known, revision: page.revision } : ours;
      await run('delete_page', { slug: page.slug, expected_revision: page.revision, reason: 'Gone from Google' });
      items.set({ ...next, gone: true });
      ran.deleted++;
    },
    /** Those with a page now. */
    live: (kind: string) => [...items.all.values()].filter(i => i.k.startsWith(kind) && !i.gone && !i.left && !i.named),
  };
}

const say = (text: string) => process.stderr.write(`[google] ${text.split('\n')[0]}\n`);
const why = (e: unknown) => String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 300);
/** It's about the account or the brain, not about this one item. */
const isOfAll = (e: unknown) => e instanceof CredentialError ? e.code !== 'upstream' : classifyItemFailure(e).scope === 'run';

function settled(source: string, settings: GoogleSettings): GoogleSourceConfig {
  const cfg = parseGoogleSourceConfig(settings.config, '');
  if (!cfg.account) throw opError('config_error', `The Google source ${source} names no account. Nothing was read.`, `Add it again: \`gbrain sources add ${source} --kind google --account <email>\`.`);
  const lacks = lacksHere(cfg);
  if (lacks) throw rustNextRefusal(`${lacks} for the Google source ${source}`);
  return cfg;
}

async function tokensOf(cfg: GoogleSourceConfig) {
  if (cfg.access === 'command') return { tokens: new CommandAccessProvider(cfg.tokenCommand ?? '') };
  if (cfg.access === 'env') return { tokens: new EnvAccessProvider(cfg.tokenEnv ?? '') };
  const vault = openVault();
  const entry = await vault.get(credentialId('google', cfg.account));
  if (!entry) throw new CredentialError('not_connected', ` for ${cfg.account} — run: gbrain google connect --account ${cfg.account}`);
  return { tokens: new GoogleTokenProvider(vault, entry.id), clientId: entry.meta.client_id };
}

/** Takes in what is new at Google for one source. */
async function readGoogle(gbrain: GBrainConfig, config: RustNextConfig, source: string, root: string | undefined, full: boolean): Promise<GoogleRun> {
  const { dir } = config;
  const settings = googleSettings(dir, source)!;
  const cfg = settled(source, settings);
  const { tokens, clientId } = await tokensOf(cfg);
  const clients = [tokens, fetch, say, clientId] as const;
  const ran: GoogleRun = { at: new Date().toISOString(), saved: 0, deleted: 0, waiting: 0, failing: [], errors: {}, notes: [] };
  // Without the list of items nobody could tell which pages came from Google, so all of them are read again.
  full ||= !existsSync(join(dir, 'google', `${source}.items`));
  const pages = await pagesOf(gbrain, config, dir, source, root, ran, settings);
  const waiting = new Map((settings.waiting ?? []).map(w => [w.k, w]));
  let kept = 0;
  const save = (now = true) => {
    if (!now && Date.now() - kept < 5000) return;
    settings.waiting = [...waiting.values()];
    keep(dir, source, settings);
    kept = Date.now();
  };
  const first = (more: Waiting[]) => {
    const old = [...waiting.values()].filter(w => !more.some(m => m.k === w.k));
    waiting.clear();
    for (const w of [...more, ...old]) waiting.set(w.k, w);
  };
  let inARow = 0;
  const failed = (k: string, e: unknown, was: Waiting = { k }) => {
    if (isOfAll(e)) throw e;
    const tries = (was.tries ?? 0) + 1;
    waiting.set(k, { ...was, tries, why: why(e), ...(tries >= TRIES ? { at: Date.now() + DAY } : {}) });
    ran.failing.push({ item: k, why: why(e) });
    if (++inARow >= 10) throw e;
  };
  /** Each one that waits: fetched, then its page saved, moved on or deleted. */
  async function drain<T>(kind: 't' | 'c' | 'e', fetchOne: (id: string) => Promise<T | null>, apply: (id: string, item: T) => Promise<void>) {
    const due = [...waiting.values()].filter(w => w.k.startsWith(kind) && (w.at ?? 0) <= Date.now());
    for (let i = 0; i < due.length; i += AT_ONCE) {
      const some = due.slice(i, i + AT_ONCE);
      const got = await Promise.allSettled(some.map(w => fetchOne(w.k.slice(2))));
      for (const [n, w] of some.entries()) {
        const one = got[n]!;
        try {
          if (one.status === 'rejected') throw one.reason;
          if (one.value !== null) await apply(w.k.slice(2), one.value);
          else if (w.unlisted || kind !== 't') await pages.remove(w.k);
          waiting.delete(w.k);
          inARow = 0;
        } catch (e) { failed(w.k, e, w); }
        save(false);
      }
      if (due.length > 200 && i % 200 === 0 && i > 0) say(`${source}: ${i} of ${due.length} read`);
    }
    save();
  }
  /** Pages whose item a complete list didn't name. */
  const missing = (what: GoogleService, items: Item[]) => {
    const again = (settings.again ?? []).filter(s => s !== what);
    settings.again = again;
    if (items.length <= MOST_DELETED || massReconcileAllowed()) return first(items.map(i => ({ k: i.k, unlisted: true as const })));
    again.push(what);
    ran.errors[what] = `${items.length} ${what} pages would go, because Google's list doesn't have them. That's more than ${MOST_DELETED}, so none went. If it's right, run it again with GBRAIN_ALLOW_MASS_RECONCILE=1.`;
  };

  async function gmail() {
    const client = new GmailClient(...clients);
    const floor = Date.now() - cfg.historyDays * DAY;
    const threadsSince = async (from: number) => [...new Set((await client.listMessageIds(`after:${Math.floor(from / 1000) - 1}`, { maxPages: Infinity })).map(m => m.threadId))];
    const compare = (ids: string[]) => { const listed = new Set(ids); missing('gmail', pages.live('t:').filter(i => Date.parse(i.date ?? '') >= floor && !listed.has(i.k.slice(2)))); };
    const list = async (from: number) => {
      const at = (await client.getProfile()).historyId;
      const ids = await threadsSince(from);
      first(ids.map(id => ({ k: `t:${id}` })));
      settings.gmail = { history: at, since: Math.min(floor, settings.gmail?.since ?? floor), read: Date.now() };
      return ids;
    };
    const was = settings.gmail;
    if (!was || full || floor < was.since) {
      compare(await list(floor));
    } else try {
      const { threadIds, newHistoryId } = await client.listHistoryThreadIds(was.history);
      first(threadIds.map(id => ({ k: `t:${id}` })));
      settings.gmail = { ...was, history: newHistoryId ?? was.history, read: Date.now() };
      if (settings.again?.includes('gmail')) compare(await threadsSince(floor));
    } catch (e) {
      if (!(e instanceof GoogleCursorExpiredError)) throw e;
      await list(Math.max(floor, was.read - DAY));
      // What was trashed meanwhile is in no list of changes.
      compare(await threadsSince(floor));
    }
    save();
    await drain('t', async id => {
      try { return await client.getThread(id, cfg.account); } catch (e) { if (e instanceof GoogleCursorExpiredError) return null; throw e; }
    }, async (id, thread) => {
      const k = `t:${id}`;
      const last = Math.max(0, ...thread.messages.map(m => m.internalDateMs));
      const page = renderThreadPage(redactThreadBodies(thread, settings.redact_credentials), { member: null });
      if (!page) return pages.remove(k);
      if (!pages.isKnown(k) && last < floor) return;
      await pages.save(k, slugOf(page.relPath), page.markdown, new Date(last).toISOString());
    });
  }

  async function contacts() {
    const client = new PeopleClient(...clients);
    const was = settings.contacts;
    let token = full || settings.again?.includes('contacts') || was?.fields !== CONTACT_PERSON_FIELDS ? null : was.token;
    let list;
    try { list = token ? await client.listConnections({ syncToken: token }) : null; } catch (e) {
      if (!(e instanceof GoogleCursorExpiredError) && !(e instanceof GoogleSyncTokenRejectedError)) throw e;
      token = null;
    }
    list ??= await client.listConnections({});
    const { contacts: listedNow, later, isNew } = await withFirstIds(list.contacts, was?.ids, id => pages.standing(`c:${id}`));
    list.contacts = listedNow;
    // Google may not say them again.
    if (was && isNew) { was.ids = later; save(); }
    let groups = was?.groups ?? {};
    if (list.contacts.some(c => c.groups.length > 0)) try {
      const now = await client.listContactGroups();
      groups = now.complete ? now.names : { ...groups, ...now.names };
    } catch (e) { say(`the names of contact groups couldn't be read, so the last known ones are used: ${why(e)}`); }

    const apply = async (c: ContactData) => {
      const k = `c:${c.resourceName}`;
      if (c.deleted) return pages.remove(k);
      const named = { ...c, groups: c.groups.map(g => ({ id: g.id, name: groups[g.id] ?? null })) };
      const page = renderPersonPage(named, false, cfg.contactsDir);
      if (!page) return;
      if (pages.isKnown(k)) return pages.save(k, slugOf(page.relPath), page.markdown);
      // Another contact's page of this name stays his, also a deleted one. One that you wrote yourself stays yours.
      for (const slug of [personSlugFromContact(c, false, cfg.contactsDir)!, personSlugFromContact(c, true, cfg.contactsDir)!]) {
        const there = await pages.get(slug);
        if (there && !pages.isFree(there, slug)) {
          // One that names the contact and that no item has is somebody's too, unless its first text or its name says that it's from here, as after a restored backup.
          if (pages.isOf(there, k) ? !endsInHashOf(slug, c.resourceName) && !await pages.isMadeFor(k, slug) : parseMarkdown(there.content).frontmatter.google_contact_id) continue;
          if (!pages.isOf(there, k)) { ran.notes.push(`${slug} is a page of your own, so the contact of this name was left out.`); return; }
        }
        return pages.save(k, slug, page.markdown);
      }
    };
    for (const c of list.contacts) try { await apply(c); waiting.delete(`c:${c.resourceName}`); inARow = 0; } catch (e) { failed(`c:${c.resourceName}`, e, waiting.get(`c:${c.resourceName}`)); }
    if (!token) {
      const listed = new Set(list.contacts.map(c => `c:${c.resourceName}`));
      missing('contacts', pages.live('c:').filter(i => !listed.has(i.k)));
    }
    settings.contacts = { token: list.nextSyncToken ?? (token && was!.token), fields: CONTACT_PERSON_FIELDS, groups, ids: later };
    save();
    await drain('c', id => client.getContact(idAtGoogle(later, id)), (id, c) => apply({ ...c, resourceName: id }));
  }

  async function calendar() {
    const client = new CalendarClient(...clients);
    const range = new CalendarSyncWindow(Date.now(), cfg.historyDays, cfg.futureDays ?? CALENDAR_HORIZON_DAYS);
    const was = settings.calendar?.id === cfg.calendarId ? settings.calendar : undefined;
    const list = (how: { syncToken: string } | { timeMinIso: string; timeMaxIso: string }) => client.listEvents(cfg.account, { calendarId: cfg.calendarId, ...how });
    let token = full || settings.again?.includes('calendar') || !was || !(range.floorMs >= was.since!) ? null : was.token;
    let events: CalendarEventData[], next: string | null;
    try {
      let got;
      try { got = token ? await list({ syncToken: token }) : null; } catch (e) { if (!(e instanceof GoogleCursorExpiredError)) throw e; token = null; }
      got ??= await list(range.listBounds());
      ({ events, nextSyncToken: next } = got);
    } catch (e) {
      const status = calendarUnreadableStatus(e);
      if (status === null) throw e;
      throw opError('calendar_unreadable', `${cfg.account} can't read the calendar ${cfg.calendarId} (HTTP ${status}).`, `\`gbrain google calendars --account ${cfg.account}\` lists those it can read.`);
    }
    const apply = async (e: CalendarEventData) => {
      const k = `e:${e.id}`;
      const page = renderCalendarEventPage(e);
      const side = page ? range.side(e.startIso, e.endIso) : 'inside';
      const ours = pages.ours(k);
      const change = planCalendarPage(side, page && page.relPath, ours && !ours.gone ? ours.slug : null, calendarRelPath(e));
      if (change.kind === 'remove') await pages.remove(k);
      if (change.kind === 'write') await pages.save(k, slugOf(page!.relPath), page!.markdown, e.startIso, cfg.calendarId);
    };
    const each = async (some: CalendarEventData[]) => { for (const e of some) try { await apply(e); waiting.delete(`e:${e.id}`); inARow = 0; } catch (err) { failed(`e:${e.id}`, err, waiting.get(`e:${e.id}`)); } };
    await each(events);
    // A change list never names an event that only came into range.
    const from = range.coverageStartMs(was?.horizon, !token);
    if (from !== null) await each((await list(range.listBounds(from))).events);
    // A complete list doesn't name what was cancelled. The pages of a calendar that this source had before go only when everything is asked for again.
    if (!token) missing('calendar', staleCalendarPages(pages.live('e:').filter(i => full || i.cal === cfg.calendarId).map(i => ({ ...i, event_id: i.k.slice(2), start_iso: i.date ?? null })), new Set(events.map(e => e.id)), range));
    settings.calendar = { token: next ?? token, id: cfg.calendarId, since: token ? was!.since : range.floorMs, horizon: !token || from !== null ? range.ceilMs : was?.horizon };
    save();
    await drain('e', id => client.getEvent(cfg.account, cfg.calendarId, id), (_, e) => apply(e));
  }

  for (const [name, take] of Object.entries({ gmail, contacts, calendar })) {
    if (!cfg.services.includes(name as GoogleService)) continue;
    inARow = 0;
    try { await take(); } catch (e) { ran.errors[name] = isUsageLimit(e) ? GOOGLE_LIMIT : why(e); }
  }
  ran.waiting = waiting.size;
  settings.last = ran;
  if (Object.keys(ran.errors).length === 0) settings.good = ran.at;
  save();
  return ran;
}

/** The Google sources among these. */
export const googleSources = <T extends { id: string; archived: boolean }>(dir: string, sources: T[]): T[] => sources.filter(s => !s.archived && existsSync(googleSettingsFile(dir, s.id)));

export async function syncGoogle(gbrain: GBrainConfig, config: RustNextConfig, source: string, root: string | undefined, full: boolean): Promise<GoogleRun> {
  const lockRoot = join(config.dir, 'google');
  const lock = await acquirePageLock(source, { lockRoot });
  const nothing: GoogleRun = { at: new Date().toISOString(), saved: 0, deleted: 0, waiting: 0, failing: [], errors: {}, notes: [] };
  if (!lock) return { ...nothing, notes: ['Another run is reading Google for this source now.'] };
  const alive = setInterval(() => { void lock.refresh(); }, 60_000);
  try { return await readGoogle(gbrain, config, source, root, full); } catch (e) {
    const ran = { ...nothing, errors: { google: why(e) } };
    // Settings that can't be read are what went wrong then, and stay as they are.
    try { const settings = googleSettings(config.dir, source); if (settings) keep(config.dir, source, { ...settings, last: ran }); } catch { /* `ran` says it */ }
    return ran;
  } finally { clearInterval(alive); await lock.release(); }
}

/** What a run did, or how a source stands, line by line. */
export function googleLines(ran: GoogleRun | undefined): string[] {
  if (!ran) return ['Google: not read yet. `gbrain sync` reads it.'];
  return [
    `Google: ${ran.saved} saved, ${ran.deleted} deleted${ran.waiting ? `, ${ran.waiting} still to read` : ''}`,
    ...Object.entries(ran.errors).map(([what, text]) => `  ${what} failed: ${text}`), ...ran.notes.map(n => `  ${n}`),
    ...ran.failing.slice(0, 5).map(f => `  not saved: ${f.item}: ${f.why}`), ...(ran.failing.length > 5 ? [`  and ${ran.failing.length - 5} more`] : []),
  ];
}

const TUNING = ['--history-days', '--future-days', '--calendar-id', '--contacts-dir'];

/** What the pages of a Google source say about where they came from: a line for each item's page, and every page that names an item. `was`: the source as a moved brain had it. */
async function pagesHere(config: RustNextConfig, source: string, now?: GoogleSettings): Promise<{ items: Item[]; naming: Map<string, Naming>; live: Map<string, Array<Record<string, unknown>>>; was: { far: Partial<GoogleSoFar>; kept: Record<string, unknown>; cfg: GoogleSourceConfig; calendar: string } | null }> {
  const { was, beside, pages } = (await ask(config, { op: 'filled', source, of: Object.values(ID_KEY), with: ['date', 'start', ...LABELS], lead: true })).filled as { was: { config?: unknown } | null; beside: string[] | null; pages: OldPage[] };
  const said = configThere(was?.config);
  const { g_dir: _dir, g_managed: _managed, ...kept } = Object.fromEntries(Object.entries(said).filter(([key]) => key.startsWith('g_')));
  const cfg = parseGoogleSourceConfig(kept, ''), far = JSON.parse(beside?.[0] ?? '{}') as Partial<GoogleSoFar>;
  const dir = now ? parseGoogleSourceConfig(now.config, '').contactsDir : cfg.contactsDir;
  const calendar = now?.calendar?.id ?? far.calendar_id ?? cfg.calendarId;
  const items = new Map<string, Item>(), naming = new Map<string, Naming>(), live = new Map<string, Array<Record<string, unknown>>>(), keptPages = new Set(said[KEPT_CONTACT_PAGES] as string[] | undefined);
  // One without that day was deleted here.
  const order = (p: OldPage) => p.deleted ? p.was?.deleted_at ?? '~' : '~~';
  // Whether Google's item or a person was why one is deleted the old brain didn't note, and there either came back with its item, as it does here.
  // A private live page counts before an open one, which everybody would read the news on. Of several the first counts, as it did there, or else the page
  // that was deleted last. One of somebody's own that names an item isn't the item's.
  pages.sort((a, b) => order(a) < order(b) ? -1 : 1);
  for (const [kind, key] of Object.entries(ID_KEY)) {
    const rows = pages.flatMap(p => typeof p.fields[key] === 'string' ? [{ p, slug: p.slug, title: null, dir: kind === 'c' ? dir : null, item: p.fields[key], made_for: madeFor(key, p.first[key]!, p.was_service, p.was?.version_history_gap_at), kept: kind === 'c' && keptPages.has(keptContactPage(p.slug, p.fields[key])) }] : []);
    const marks = [...new Set(rows.filter(row => row.made_for === 'text').map(row => markOfItem({ [key]: row.item })))];
    if (marks.length) { const { purged } = await ask(config, { op: 'purged', source, hashes: marks }) as { purged: boolean[] }; forgetTextOfPurged(key, rows, new Set(marks.filter((_, i) => purged[i]))); }
    const own = madeForItem(rows), proven = new Set([...own].map(row => row.item));
    for (const row of rows) {
      const { p, item: id } = row, date = p.fields[kind === 'e' ? 'start' : 'date'];
      const k = `${kind}:${id}`, isPrivate = p.fields.visibility === 'private', before = items.get(k);
      const is = { own: own.has(row) || row.made_for === 'text' && !p.was && !proven.has(row.item), sure: own.has(row), isPrivate, deleted: p.deleted };
      naming.set(`${k} ${p.slug}`, is);
      if (!p.deleted) live.set(k, [...live.get(k) ?? [], Object.fromEntries(LABELS.filter(label => label in p.fields).map(label => [label, p.fields[label]]))]);
      if (!own.has(row)) continue;
      if (before && !before.gone && !before.left && (!isPrivate || naming.get(k)!.isPrivate)) continue;
      // By the item alone: the page chosen for it.
      naming.set(k, is);
      items.set(k, {
        k, slug: p.slug, revision: '', old: true, ...(typeof date === 'string' ? { date } : {}), ...(kind === 'e' ? { cal: calendar } : {}),
        ...(!p.deleted ? {} : p.was?.deleted_at ? { gone: true as const } : { left: true as const }),
      });
    }
  }
  return { items: [...items.values()], naming, live, was: said.kind === 'google' ? { far, kept, cfg, calendar } : null };
}

/** The settings of a Google source that came with a moved brain, and how far that brain had read. Null if it isn't one. */
async function movedHere(config: RustNextConfig, source: string): Promise<{ settings: GoogleSettings; items: Item[] } | null> {
  const { items, was } = await pagesHere(config, source);
  if (!was) return null;
  const { far, kept, cfg, calendar } = was, since = Date.now() - cfg.historyDays * DAY;
  const keyOf = (held: string) => held.startsWith('contact:') ? `c:${held.slice(8)}` : held.startsWith(`event:${calendar}:`) ? `e:${held.slice(calendar.length + 7)}` : held.includes(':') ? null : `t:${held}`;
  const waiting = new Set([...(far.gmail_pending_thread_ids ?? []).map(id => `t:${id}`), ...(far.failing ?? []).map(keyOf).filter(k => k !== null)]);
  return { items, settings: {
    config: kept, own_pages: true, made_pages: true, ...(far.redact ? { redact_credentials: true } : {}), waiting: [...waiting].map(k => ({ k })),
    ...(far.gmail_history_id && far.gmail_backfill_done && !far.gmail_gap_open ? { gmail: { history: far.gmail_history_id, since: far.gmail_backfill_cutoff_ms ?? since, read: far.gmail_newest_ms ?? 0 } } : {}),
    contacts: { token: far.contacts_relisting ? null : far.contacts_sync_token ?? null, fields: far.contacts_person_fields ?? '', groups: far.contact_groups ?? {}, ids: far.contact_ids },
    ...(far.calendar_sync_token ? { calendar: { token: far.calendar_sync_token, id: calendar, since, ...(far.calendar_horizon_ms ? { horizon: far.calendar_horizon_ms } : {}) } } : {}),
  } };
}

/** `gbrain sources add <id> --kind google`. The same again changes the settings. One that came with a moved brain keeps the settings it had, and goes on where that brain stopped. */
export async function addGoogle(config: RustNextConfig, args: string[], sources: Array<{ id: string }>): Promise<void> {
  const { word, flags, json } = read('gbrain sources add', args, ['--kind', '--account', '--services', '--access', '--token-command', '--token-env', ...TUNING], ['--federated', '--no-federated', '--redact-credentials', '--json'], 1);
  if (flags.get('--kind') !== 'google') throw rustNextRefusal(`sources of the kind ${flags.get('--kind')}`);
  if (!word) throw usage('`gbrain sources add` needs the name of the new source.', 'Such as `gbrain sources add mail --kind google --account you@example.com`.');
  validId(word);
  const known = googleSettings(config.dir, word);
  const moved = !known && sources.some(s => s.id === word) ? await movedHere(config, word) : null;
  const was = known ?? moved?.settings ?? null;
  const old = moved && parseGoogleSourceConfig(moved.settings.config, '');
  const account = (flags.get('--account') ?? old?.account ?? '').trim().toLowerCase();
  if (!account.includes('@')) throw usage('--kind google needs --account with the address of the Google account.', '`gbrain google status` shows the connected ones.');
  if (flags.has('--federated') && flags.has('--no-federated')) throw usage('--federated and --no-federated say opposite things.', 'Leave one of them out.');
  const services = flags.get('--services')?.split(',').map(s => s.trim().toLowerCase()).filter(Boolean) ?? null;
  if (services && (services.length === 0 || services.some(s => !(ALL_GOOGLE_SERVICES as readonly string[]).includes(s)))) throw usage('--services takes gmail, calendar and contacts, with commas between them.', 'Leave it out for all three.');
  const access = flags.get('--access');
  if (access === 'gbrainio') throw rustNextRefusal('access to mail through gbrain.io');
  if (!was && sources.some(s => s.id === word)) throw usage(`${word} is a source already, and not one of Google's.`, 'Choose another name.');
  if (was && parseGoogleSourceConfig(was.config, '').account !== account) throw usage(`${word} is of the account ${String(was.config.g_account)} already.`, 'Choose another name for this account.');
  const tuning = { ...defaultGoogleAddTuning(), ...(old ? { historyDays: old.historyDays, futureDays: old.futureDays, calendarId: old.calendarId, contactsDir: old.contactsDir } : {}) };
  for (const flag of TUNING) if (flags.has(flag)) parseGoogleAddFlag(flag, flags.get(flag), tuning);
  const reads = old && !access ? { access: old.access, tokenCommand: old.tokenCommand, tokenEnv: old.tokenEnv } : { access, tokenCommand: flags.get('--token-command'), tokenEnv: flags.get('--token-env') };
  const { g_access: _a, g_token_command: _c, g_token_env: _e, ...others } = moved?.settings.config ?? {};
  const next: GoogleSettings = { ...was, config: {
    ...others, g_account: account, g_services: (services ?? old?.services ?? ALL_GOOGLE_SERVICES).join(','), g_history_days: tuning.historyDays, ...googleTuningConfig(tuning),
    ...(reads.access && reads.access !== 'vault' ? { g_access: reads.access } : {}), ...(reads.tokenCommand ? { g_token_command: reads.tokenCommand } : {}), ...(reads.tokenEnv ? { g_token_env: reads.tokenEnv } : {}),
  }, ...(flags.has('--redact-credentials') || was?.redact_credentials ? { redact_credentials: true } : {}) };
  const { services: all } = settled(word, next);
  await preflightGoogleAccess({ ...reads, account, services: all, tuning });
  if (!sources.some(s => s.id === word)) {
    await newSource(config, word);
  }
  if (flags.has('--federated') || flags.has('--no-federated')) await ask(config, { op: 'change_source', source: word, open: flags.has('--federated') });
  const { open } = ((await ask(config, { op: 'sources' })).sources as Array<{ id: string; open: boolean }>).find(s => s.id === word)!;
  if (moved) {
    mkdirSync(join(config.dir, 'google'), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(join(config.dir, 'google', `${word}.items`), moved.items.map(i => `${JSON.stringify(i)}\n`).join(''), { mode: 0o600 });
  }
  keep(config.dir, word, next);
  if (json) { await writeJsonDocument(JSON.stringify({ id: word, name: word, kind: 'google', account, services: all, federated: open })); return; }
  process.stdout.write(`${moved ? 'Took over' : was ? 'Changed' : 'Added'} ${word}: ${all.join(', ')} of ${account}. ${open ? 'Everybody in this brain reads what isn\'t private in it.' : 'Only you read it.'}\n\`gbrain sync --source ${word}\` reads ${moved ? 'what is new since the brain was moved' : `it now, the last ${tuning.historyDays} days first`}.\n`);
}
