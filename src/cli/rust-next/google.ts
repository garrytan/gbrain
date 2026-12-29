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
import { withLabels } from '../../core/connectors/owner-labels.ts';
import { CredentialError } from '../../core/creds/errors.ts';
import { GoogleTokenProvider } from '../../core/creds/providers/google.ts';
import { credentialId, openVault } from '../../core/creds/vault.ts';
import { gitChildEnv } from '../../core/git-env.ts';
import { CommandAccessProvider, EnvAccessProvider } from '../../core/google/access.ts';
import { CALENDAR_HORIZON_DAYS, CalendarSyncWindow, planCalendarPage, staleCalendarPages } from '../../core/google/calendar-window.ts';
import { redactThreadBodies } from '../../core/google/gmail-redact.ts';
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
import { googleSettings, googleSettingsFile, type GoogleRun, type GoogleSettings, type Waiting } from '../../core/rust-next/google-settings.ts';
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
}
function keep(dir: string, source: string, settings: GoogleSettings) {
  mkdirSync(join(dir, 'google'), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(googleSettingsFile(dir, source), `${JSON.stringify(settings, null, 1)}\n`, { mode: 0o600 });
}

/** What was saved, the last line for each item. */
function openItems(dir: string, source: string) {
  const file = join(dir, 'google', `${source}.items`);
  const all = new Map<string, Item>();
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  // A line that a crash cut short is one whose page is read again.
  for (const line of lines) try { const item = JSON.parse(line) as Item; all.set(item.k, item); } catch { /* as above */ }
  if (lines.length > 2 * all.size) atomicWriteFileSync(file, [...all.values()].map(i => `${JSON.stringify(i)}\n`).join(''), { mode: 0o600 });
  return {
    all,
    set(item: Item) {
      all.set(item.k, item);
      appendFileSync(file, `${JSON.stringify(item)}\n`, { mode: 0o600 });
    },
  };
}

const idKey = { t: 'thread_id', c: 'google_contact_id', e: 'event_id' } as const;
const slugOf = (path: string) => path.replace(/\.md$/, '');
interface Page { slug: string; content: string; revision: string; deleted?: boolean }

/** The pages of one source, as Google's items have them. */
function pagesOf(gbrain: GBrainConfig, dir: string, source: string, root: string | undefined, ran: GoogleRun) {
  const items = openItems(dir, source);
  const run = (name: string, params: Record<string, unknown>) => runRustNextCommand(gbrain, { local: true }, { program: 'gbrain', source }, name, { ...params, source_id: source }) as Promise<Record<string, unknown>>;
  async function get(slug: string): Promise<Page | null> {
    try { return await run('get_page', { slug, include_content: true, include_deleted: true }) as unknown as Page; } catch (e) {
      if (e instanceof OperationError && ['page_not_found', 'not_found'].includes(e.code)) return null;
      throw e;
    }
  }
  const put = async (slug: string, content: string, expected_revision?: string) => (await run('put_page', { slug, content, reason: 'From Google', ...(expected_revision ? { expected_revision } : {}) })).revision as string;
  const isOf = (page: Page, k: string) => parseMarkdown(page.content).frontmatter[idKey[k[0] as 't']] === k.slice(2);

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

  /** The new text with everything on the page that isn't Google's, or null if nobody can tell what that is. The engine keeps the tables of facts and takes itself. */
  function withTheirs(page: Page, render: string, ours: Item | undefined): { content: string; own: boolean } | null {
    const labelled = withLabels(render, parseMarkdown(page.content).frontmatter);
    const [was, is] = [parseMarkdown(page.content), parseMarkdown(labelled)];
    const before = page.revision !== ours?.revision && ours ? lastRender(page.slug, ours.revision) : null;
    // A line there can be of a message that is gone now, or yours.
    const ids = (of: typeof was) => [of.frontmatter.message_ids].flat().filter(Boolean);
    if (page.revision !== ours?.revision && before === null && ids(was).some(id => !ids(is).includes(id))) return null;
    const own = ownTextBeside(was, is, page.revision === ours?.revision ? 'page' : before === null ? null : { sure: true, text: parseMarkdown(before) });
    const tags = [...new Set([...is.tags, ...was.tags])];
    if (own.length === 0 && !was.timeline && tags.length === is.tags.length) return { content: labelled, own: labelled !== render };
    return { content: serializeMarkdown(is.frontmatter, withOwnTextSection(is.compiled_truth, own), was.timeline, { type: is.type, title: is.title, tags }), own: true };
  }

  return {
    items: items.all,
    get,
    isOf,
    async save(k: string, wanted: string, render: string, date?: string, cal?: string) {
      const ours = items.all.get(k);
      if (ours?.left) return;
      const slug = ours?.slug ?? wanted;
      const done = (revision: string, more: Partial<Item> = {}) => { items.set({ k, slug, revision, ...(date ? { date } : {}), ...(cal ? { cal } : {}), ...more }); if (revision !== ours?.revision || ours.gone) ran.saved++; };
      // One that this file doesn't know is looked for first: it may have been deleted before the file was made.
      let page = ours ? null : await get(slug);
      if (ours ? !ours.gone && !ours.own : !page) try { done(await put(slug, render, ours?.revision)); return; } catch (e) {
        // Somebody has changed or deleted it.
        if (!(e instanceof OperationError) || classifyItemFailure(e).scope === 'run') throw e;
      }
      page ??= await get(slug);
      if (page?.deleted && ours?.gone) { await run('restore_page', { slug }); page = await get(slug); }
      if (!page) {
        // One that was here was purged, also after we had deleted it.
        if (ours) items.set({ ...ours, left: true }); else done(await put(slug, render));
        return;
      }
      if (page.deleted) { items.set({ k, slug, revision: page.revision, left: true }); return; }
      if (!isOf(page, k)) { ran.notes.push(`${page.slug} is a page of your own, so nothing from Google was written there.`); return; }
      const text = withTheirs(page, render, ours);
      if (!text) { ran.notes.push(`${page.slug} stays as it is: a message of it is gone from Gmail, somebody changed the page, and what was changed can't be told from that message.`); return; }
      const { content, own } = text;
      done(content.trim() === page.content.trim() ? page.revision : await put(page.slug, content, page.revision), own ? { own } : {});
    },
    async remove(k: string) {
      const ours = items.all.get(k);
      if (!ours || ours.gone || ours.left) return;
      const page = await get(ours.slug);
      if (!page || page.deleted) { items.set({ ...ours, left: true }); return; }
      if (!isOf(page, k)) return;
      await run('delete_page', { slug: page.slug, expected_revision: page.revision, reason: 'Gone from Google' });
      items.set({ ...ours, gone: true });
      ran.deleted++;
    },
    /** Those with a page now. */
    live: (kind: string) => [...items.all.values()].filter(i => i.k.startsWith(kind) && !i.gone && !i.left),
  };
}

const say = (text: string) => process.stderr.write(`[google] ${text.split('\n')[0]}\n`);
const why = (e: unknown) => String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 300);
/** It's about the account or the brain, not about this one item. */
const isOfAll = (e: unknown) => e instanceof CredentialError ? e.code !== 'upstream' : classifyItemFailure(e).scope === 'run';

function settled(source: string, settings: GoogleSettings): GoogleSourceConfig {
  const cfg = parseGoogleSourceConfig(settings.config, '');
  if (!cfg.account) throw opError('config_error', `The Google source ${source} names no account. Nothing was read.`, `Add it again: \`gbrain sources add ${source} --kind google --account <email>\`.`);
  // Without them mail would be saved that the owner wants kept out or private.
  const lacks = [...(cfg.access === 'gbrainio' ? ['access through gbrain.io'] : []), ...(cfg.ingestTiers ? ['ingest tiers'] : []), ...(cfg.privateSendersFile ? ['a list of private senders'] : [])];
  if (lacks.length) throw rustNextRefusal(`${lacks.join(' and ')} for the Google source ${source}`);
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
async function readGoogle(gbrain: GBrainConfig, dir: string, source: string, root: string | undefined, full: boolean): Promise<GoogleRun> {
  const settings = googleSettings(dir, source)!;
  const cfg = settled(source, settings);
  const { tokens, clientId } = await tokensOf(cfg);
  const clients = [tokens, fetch, say, clientId] as const;
  const ran: GoogleRun = { at: new Date().toISOString(), saved: 0, deleted: 0, waiting: 0, failing: [], errors: {}, notes: [] };
  const pages = pagesOf(gbrain, dir, source, root, ran);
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
      if (!pages.items.has(k) && last < floor) return;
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
      if (pages.items.has(k)) return pages.save(k, '', page.markdown);
      // Another contact's page of this name stays his, also a deleted one. One that you wrote yourself stays yours.
      for (const slug of [personSlugFromContact(c, false, cfg.contactsDir)!, personSlugFromContact(c, true, cfg.contactsDir)!]) {
        const there = await pages.get(slug);
        const owner = there && parseMarkdown(there.content).frontmatter.google_contact_id;
        if (there && owner && owner !== c.resourceName) continue;
        if (there && !owner) { if (!there.deleted) ran.notes.push(`${slug} is a page of your own, so the contact of this name was left out.`); return; }
        return pages.save(k, slug, page.markdown);
      }
    };
    for (const c of list.contacts) try { await apply(c); waiting.delete(`c:${c.resourceName}`); inARow = 0; } catch (e) { failed(`c:${c.resourceName}`, e, waiting.get(`c:${c.resourceName}`)); }
    if (!token) {
      const listed = new Set(list.contacts.map(c => `c:${c.resourceName}`));
      missing('contacts', pages.live('c:').filter(i => !listed.has(i.k)));
    }
    settings.contacts = { token: list.nextSyncToken ?? (token && was!.token), fields: CONTACT_PERSON_FIELDS, groups };
    save();
    await drain('c', id => client.getContact(id), (_, c) => apply(c));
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
      const ours = pages.items.get(k);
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
    try { await take(); } catch (e) { ran.errors[name] = isUsageLimit(e) ? 'Google takes no more requests for now. The rest is read next time.' : why(e); }
  }
  ran.waiting = waiting.size;
  settings.last = ran;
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
  try { return await readGoogle(gbrain, config.dir, source, root, full); } catch (e) { return { ...nothing, errors: { google: why(e) } }; } finally { clearInterval(alive); await lock.release(); }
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

/** `gbrain sources add <id> --kind google`. The same again changes the settings. */
export async function addGoogle(config: RustNextConfig, args: string[], sources: Array<{ id: string }>): Promise<void> {
  const { word, flags, json } = read('gbrain sources add', args, ['--kind', '--account', '--services', '--access', '--token-command', '--token-env', ...TUNING], ['--federated', '--no-federated', '--redact-credentials', '--json'], 1);
  if (flags.get('--kind') !== 'google') throw rustNextRefusal(`sources of the kind ${flags.get('--kind')}`);
  if (!word) throw usage('`gbrain sources add` needs the name of the new source.', 'Such as `gbrain sources add mail --kind google --account you@example.com`.');
  validId(word);
  const account = (flags.get('--account') ?? '').trim().toLowerCase();
  if (!account.includes('@')) throw usage('--kind google needs --account with the address of the Google account.', '`gbrain google status` shows the connected ones.');
  if (flags.has('--federated') && flags.has('--no-federated')) throw usage('--federated and --no-federated say opposite things.', 'Leave one of them out.');
  const services = flags.get('--services')?.split(',').map(s => s.trim().toLowerCase()).filter(Boolean) ?? null;
  if (services && (services.length === 0 || services.some(s => !(ALL_GOOGLE_SERVICES as readonly string[]).includes(s)))) throw usage('--services takes gmail, calendar and contacts, with commas between them.', 'Leave it out for all three.');
  const access = flags.get('--access');
  if (access === 'gbrainio') throw rustNextRefusal('access to mail through gbrain.io');
  const was = googleSettings(config.dir, word);
  if (!was && sources.some(s => s.id === word)) throw usage(`${word} is a source already, and not one of Google's.`, 'Choose another name.');
  if (was && was.config.g_account !== account) throw usage(`${word} is of the account ${String(was.config.g_account)} already.`, 'Choose another name for this account.');
  const tuning = defaultGoogleAddTuning();
  for (const flag of TUNING) if (flags.has(flag)) parseGoogleAddFlag(flag, flags.get(flag), tuning);
  await preflightGoogleAccess({ access, tokenCommand: flags.get('--token-command'), tokenEnv: flags.get('--token-env'), account, services, tuning });
  if (!sources.some(s => s.id === word)) {
    await newSource(config, word);
  }
  if (flags.has('--federated') || flags.has('--no-federated')) await ask(config, { op: 'change_source', source: word, open: flags.has('--federated') });
  const { open } = ((await ask(config, { op: 'sources' })).sources as Array<{ id: string; open: boolean }>).find(s => s.id === word)!;
  keep(config.dir, word, { ...was, config: {
    g_account: account, g_services: (services ?? ALL_GOOGLE_SERVICES).join(','), g_history_days: tuning.historyDays, ...googleTuningConfig(tuning),
    ...(access && access !== 'vault' ? { g_access: access } : {}), ...(flags.has('--token-command') ? { g_token_command: flags.get('--token-command') } : {}), ...(flags.has('--token-env') ? { g_token_env: flags.get('--token-env') } : {}),
  }, ...(flags.has('--redact-credentials') || was?.redact_credentials ? { redact_credentials: true } : {}) });
  if (json) { await writeJsonDocument(JSON.stringify({ id: word, name: word, kind: 'google', account, services: services ?? ALL_GOOGLE_SERVICES, federated: open })); return; }
  process.stdout.write(`${was ? 'Changed' : 'Added'} ${word}: ${(services ?? ALL_GOOGLE_SERVICES).join(', ')} of ${account}. ${open ? 'Everybody in this brain reads what isn\'t private in it.' : 'Only you read it.'}\n\`gbrain sync --source ${word}\` reads it now, the last ${tuning.historyDays} days first.\n`);
}
