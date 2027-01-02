/**
 * An account's own posts and its mentions at X, one page a day each, read with an app's own key. This part knows no
 * database: pages and position go to a `CollectorRun` (`../connectors/saving.ts`).
 *
 * What has to be read is kept as spans of whole days for each stream and read newest first. Every run reads the days since
 * the last one again, from scratch, so an edit arrives (X allows one for 30 minutes). Once a day it looks further back,
 * `LOOKBACK_DAYS`, which brings deletions and the public numbers up to date. Older posts, and a longer time without a run,
 * are spans like any other: what one run doesn't reach, the next goes on with.
 *
 * X ends a timeline after the newest 3,200 posts or 800 mentions without saying so. What lies behind is taken from the
 * search of all posts, but only where it is missing: after a longer gap, or back to a start the owner chose. Without a start,
 * the history is what the timelines give. Where the app may not search the archive, the last 7 days come from the search of
 * recent posts and the rest is set aside as a gap, which the source's status shows and later runs try again.
 *
 * Nothing leaves a page because X didn't list it. A post that is missing is asked for by its ID: X shows it, and it stays;
 * X says it is gone or may not be shown, and it leaves the page; X says neither, and the whole day stays as it is. Which
 * posts a page has stands in the position for the days looked at again, and in the header of the page for every other.
 */
import { ConnectorHttpError, ConnectorNetworkError } from '../connectors/client.ts';
import { connectorRender } from '../connectors/connector-text.ts';
import { CollectorStoppedError, type AsideItem, type CollectorEnd, type CollectorRun } from '../connectors/saving.ts';
import { parseMarkdown } from '../markdown.ts';
import { X_RECENT_MS, XAccountUnavailableError, XArchiveRefusedError, XShapeError, type XApi, type XPage, type XRange } from './client.ts';
import { XDays, zonesOfLines, type XZone } from './days.ts';
import { emptiedXPage, renderXDay, xDayItem, xDayPrint, xNumbersPrint } from './render.ts';
import { X_STREAMS, type XAccount, type XPost, type XStream, type XUser } from './types.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const LOOKBACK_DAYS: Readonly<Record<XStream, number>> = { posts: 7, mentions: 2 };
/** From so many posts on, a timeline that ends may have ended at X's reach. Well below it, because X leaves out what was deleted. */
const MAY_BE_CUT: Readonly<Record<XStream, number>> = { posts: 2000, mentions: 500 };
/** So much of a run goes to older posts at most. */
const HISTORY_MS = 10 * 60_000;
const KEEP_EVERY_MS = 30_000;
const PEOPLE_MAX_AGE_MS = 7 * DAY;
/** X's first post. */
export const X_BEGAN = Date.parse('2006-03-21T00:00:00Z');

export interface XSettings {
  /** The IANA zone whose midnight starts a page, from the next day on. Null: the one it was, at first the computer's. */
  timezone: string | null;
  streams: readonly XStream[];
  /** Epoch ms: read back to here, also behind what the timeline gives. Null: what the timeline gives. */
  start: Readonly<Record<XStream, number | null>>;
}

/** Days still to read: from <= time < to. */
interface XSpan {
  from: number;
  to: number;
  /** Posts the timeline gave above `to`, to see when it reaches its end. */
  above: number;
  /** Everything before was read once. */
  seen?: number;
  /** Read by search: all posts, or the last 7 days when the app may not. */
  by?: 'archive' | 'recent';
  /** It is set aside under this ID. */
  gap?: string;
}

interface XSavedDay {
  /** Empty: known from its page alone, which may lack what came after it. */
  print: string;
  numbers: string;
  /** What X showed of the posts beside them. */
  others: string;
  ids: string[];
  pages: number;
  isPartial?: true;
  /** The page isn't what it should be and was set aside, so this is kept until it is made again. */
  isOpen?: true;
}

export interface XStreamPosition {
  version: 1;
  zones: readonly XZone[];
  start: number | null;
  /** When the first run began. Older posts are history. */
  begun: number;
  /** When the last run began that has put its days into `todo`. */
  read_to: number;
  /** When the last run began that looked at all of the last days again. */
  looked_at: number;
  /** The start of the earliest day saved. */
  oldest: number | null;
  todo: XSpan[];
  /** The days that are looked at again. */
  days: Record<string, XSavedDay>;
}

type People = Record<string, { at: number; user: XUser | null }>;

const samePage = () => new CollectorStoppedError({ reason: 'failing', message: 'x: X gave the same page again; the run stopped' });
const codeError = (code: string, message: string) => Object.assign(new Error(message), { code });

export async function collectX(api: XApi, run: CollectorRun, settings: XSettings, opts: { now?: () => number; /** X took the key. */ accepted?: () => Promise<unknown> } = {}): Promise<CollectorEnd> {
  const account = await api.account({ id: run.source.account.id }, run.signal);
  await opts.accepted?.();
  if (account.protected) throw new XAccountUnavailableError('protected', `@${account.handle}`);
  return new XRun(api, run, settings, account, opts.now ?? Date.now).collect();
}

class XRun {
  private readonly start: number;
  private readonly at = new Map<XStream, XStreamPosition>();
  private readonly calendar = new Map<XStream, XDays>();
  /** The days that had pages when this was asked first, and how many. */
  private made: Map<string, number> | null = null;
  private readonly people: People;
  /** The streams whose numbers are brought up to date in this run. */
  private readonly looking = new Set<XStream>();
  private mayUseArchive = true;
  /** What was saved, deleted or set aside since `readAside` began with a day. */
  private readonly settled = new Set<string>();
  private keptAt: number;

  constructor(private readonly api: XApi, private readonly run: CollectorRun, private readonly settings: XSettings,
    private readonly account: XAccount, private readonly now: () => number) {
    this.start = this.keptAt = now();
    this.people = run.position<People>('people') ?? {};
  }

  async collect(): Promise<CollectorEnd> {
    const { streams } = this.settings;
    try {
      for (const s of streams) await this.begin(s);
      for (const s of streams) {
        await this.readTodo(s, span => span.to <= this.days(s).dayStart(this.start - LOOKBACK_DAYS[s] * DAY), true);
        // Only now: a look that is cut short begins again with the next run.
        if (this.looking.has(s)) this.at.get(s)!.looked_at = this.start;
      }
      await this.readAside();
      const until = this.now() + HISTORY_MS;
      for (const [i, s] of streams.entries()) {
        const mine = this.now() + (until - this.now()) / (streams.length - i);
        await this.readTodo(s, () => this.now() >= mine);
      }
    } catch (error) {
      await this.keep().catch(() => undefined);
      if (error instanceof ConnectorNetworkError || error instanceof ConnectorHttpError || error instanceof XShapeError) return { stopped: { reason: 'failing', message: error.message }, more: this.isMore() };
      throw error;
    }
    for (const s of streams) this.forgetOldDays(s);
    await this.keep();
    return { more: this.isMore() };
  }

  private isMore(): boolean { return [...this.at.values()].some(p => p.todo.length > 0); }
  private days(s: XStream): XDays { return this.calendar.get(s)!; }

  /** Puts what is new since the last run on the list. Nothing is asked of X yet. */
  private async begin(s: XStream): Promise<void> {
    const now = this.start;
    const wanted = this.settings.start[s];
    const saved = this.run.position<XStreamPosition>(s);
    const zones = saved?.zones ?? await this.zonesOfPages(s);
    const timezone = this.settings.timezone ?? zones.at(-1)?.timezone ?? await this.zoneOfOthers() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const calendar = new XDays(zones).within(timezone, now);
    this.calendar.set(s, calendar);
    if (!saved) {
      const pages = await this.daysMade(s);
      this.at.set(s, { version: 1, zones: calendar.zones, start: wanted, begun: now, read_to: now, looked_at: now, oldest: pages.length ? calendar.startOf(pages[0]!) : null, days: {},
        todo: [{ from: wanted === null ? X_BEGAN : calendar.dayStart(wanted), to: now, above: 0 }] });
      // What became of these is asked also when X lists nothing of the day any more.
      for (const day of pages) if (calendar.startOf(day) >= calendar.dayStart(now - LOOKBACK_DAYS[s] * DAY)) await this.known(s, day);
      return;
    }
    saved.zones = calendar.zones;
    this.at.set(s, saved);
    if (saved.start !== wanted) {
      if (wanted !== null) {
        const from = calendar.dayStart(wanted);
        for (const span of saved.todo) span.from = Math.max(span.from, from);
        const oldest = saved.oldest ?? saved.begun;
        // How much the timeline gives above it isn't known, so behind what it gives of this the search goes on.
        if (from < oldest) saved.todo.push({ from, to: calendar.dayAfter(oldest), above: MAY_BE_CUT[s] });
      }
      saved.start = wanted;
    }
    const isLook = now - saved.looked_at >= DAY;
    if (isLook) this.looking.add(s);
    const seen = saved.read_to - HOUR;
    let fresh: XSpan = { from: calendar.dayStart(isLook ? Math.min(seen, now - LOOKBACK_DAYS[s] * DAY) : seen), to: now, above: 0, seen };
    // A span of the timeline that touches it is read in one go, so that the count to X's reach stays right.
    const rest: XSpan[] = [];
    for (const span of saved.todo) {
      if (span.from >= span.to) continue;
      if (span.by || span.to < fresh.from) rest.push(span); else fresh = { from: Math.min(span.from, fresh.from), to: now, above: 0 };
    }
    saved.todo = [fresh, ...rest].sort((a, b) => b.to - a.to);
    saved.read_to = now;
  }

  /** By `<stream>/<day>`. Waits for the saves of earlier runs, which would be missing from it. */
  private async pagesMade(): Promise<ReadonlyMap<string, number>> {
    if (this.made) return this.made;
    await this.run.page('none');
    const made = new Map<string, number>();
    for await (const { item } of this.run.items()) {
      const [s, day, part] = item.split('/');
      made.set(`${s}/${day}`, Math.max(made.get(`${s}/${day}`) ?? 0, Number(part ?? 1)));
    }
    return this.made = made;
  }

  private async headerOf(item: string): Promise<Record<string, unknown> | null> {
    const page = await this.run.page(item);
    return page === null ? null : parseMarkdown(page, 'page.md').frontmatter;
  }

  /** The oldest first. */
  private async daysMade(s: XStream): Promise<string[]> {
    return [...(await this.pagesMade()).keys()].filter(key => key.startsWith(`${s}/`)).map(key => key.slice(s.length + 1)).sort();
  }

  /** As the newest page tells them. */
  private async zonesOfPages(s: XStream): Promise<readonly XZone[]> {
    for (const day of (await this.daysMade(s)).reverse()) {
      const header = await this.headerOf(xDayItem(s, day));
      if (typeof header?.timezone === 'string') return zonesOfLines(header.timezones ?? [header.timezone]);
    }
    return [];
  }

  private async zoneOfOthers(): Promise<string | undefined> {
    for (const s of X_STREAMS) {
      const zones = this.at.get(s)?.zones ?? this.run.position<XStreamPosition>(s)?.zones ?? await this.zonesOfPages(s);
      if (zones.length) return zones.at(-1)!.timezone;
    }
    return undefined;
  }

  /** What is known of a day, if need be from its pages. */
  private async known(s: XStream, day: string): Promise<XSavedDay | undefined> {
    const { days } = this.at.get(s)!;
    const pages = days[day] ? 0 : (await this.pagesMade()).get(`${s}/${day}`) ?? 0;
    if (!pages) return days[day];
    const saved: XSavedDay = { print: '', numbers: '', others: '', ids: [], pages };
    for (let i = 1; i <= pages; i++) {
      const header = await this.headerOf(xDayItem(s, day, i));
      saved.ids.push(...String(header?.post_ids ?? '').split(' ').filter(Boolean));
      if (header?.partial === true) saved.isPartial = true;
    }
    return days[day] = saved;
  }

  /** Reads what is on the list until `isEnough`, which is asked after each whole day. `onlyFirst`: the newest span and no other. */
  private async readTodo(s: XStream, isEnough: (span: XSpan) => boolean, onlyFirst = false): Promise<void> {
    const { todo } = this.at.get(s)!;
    while (todo.length > 0 && !isEnough(todo[0]!)) {
      const span = todo[0]!;
      const isDone = await this.readSpan(s, span, () => isEnough(span));
      if (!isDone) return;
      todo.splice(todo.indexOf(span), 1);
      await this.keepSometimes();
      if (onlyFirst) return;
    }
  }

  /** True when nothing of the span is left. */
  private async readSpan(s: XStream, span: XSpan, isEnough: () => boolean): Promise<boolean> {
    const held = new Map<string, XPost>();
    const pages = new Set<string>();
    // X's mark for the next page holds only for the same question.
    let asked = { from: span.from, to: span.to };
    let next: string | null = null;
    for (;;) {
      let page: XPage;
      try { page = await this.page(s, span, { ...asked, next }); } catch (error) {
        if (!(error instanceof XArchiveRefusedError)) throw error;
        this.mayUseArchive = false;
        if (!await this.withoutArchive(s, span, error)) return true;
        asked = { from: span.from, to: span.to };
        next = null;
        continue;
      }
      for (const post of page.posts) if (post.at >= span.from && post.at < span.to) held.set(post.id, post);
      next = page.next;
      if (!next) break;
      if (pages.has(next)) throw samePage();
      pages.add(next);
      // A page ends anywhere in a day, so that day waits for the next.
      const isWhole = held.size ? this.days(s).dayAfter(earliestOf(held)) : span.to;
      if (isWhole < span.to) {
        await this.finish(s, span, held, isWhole);
        if (isEnough()) return false;
      }
    }
    const isCut = !span.by && span.above + held.size >= MAY_BE_CUT[s];
    if (isCut) await this.behindTheReach(s, span, held);
    await this.finish(s, span, held, span.from, !isCut);
    if (span.gap) await this.run.deletePage(span.gap, 'read_empty');
    return true;
  }

  private page(s: XStream, { by }: XSpan, range: XRange): Promise<XPage> {
    const { signal } = this.run;
    if (!by) return this.api.listed(s, this.account.id, range, signal);
    if (by === 'archive' && !this.mayUseArchive) throw new XArchiveRefusedError();
    // A search ends half a minute ago at the latest. What is newer, the next run reads.
    return this.api.search(by, s === 'posts' ? `from:${this.account.id}` : `@${this.account.handle} -from:${this.account.id}`,
      { ...range, to: Math.min(range.to, this.start - 30_000) }, { signal });
  }

  /** The timeline ended, perhaps only because X gives no more of it: puts what is missing behind it on the list for the search. */
  private async behindTheReach(s: XStream, span: XSpan, held: Map<string, XPost>): Promise<void> {
    const position = this.at.get(s)!;
    const end = held.size ? earliestOf(held) : span.to;
    const calendar = this.days(s);
    const wanted = Math.max(span.from, position.start ?? position.begun, span.seen ?? 0);
    const isMore = end > wanted;
    const until = Math.min(span.to, calendar.dayAfter(end));
    // Put on the list last: a run that stops before reads this stretch again and would put it there twice.
    const search = (from: number) => {
      if (!position.todo.some(other => other.by === 'archive' && other.from <= from && other.to >= until)) position.todo.push({ from, to: until, above: 0, by: 'archive' });
    };
    // What still waits further down lies behind X's reach as well.
    for (const other of position.todo) if (other !== span && !other.by && other.to <= span.to) other.above = Math.max(other.above, MAY_BE_CUT[s]);
    if (!held.size) { if (isMore) search(calendar.dayStart(wanted)); return; }
    await this.finish(s, span, held, until);
    // Of a day known from its page alone, posts may be missing that neither the page nor this part of the timeline has.
    const day = calendar.key(end);
    const isUnsure = (await this.known(s, day))?.print === '';
    await this.saveDay(s, day, [...held.values()], { isPartial: end > (span.seen ?? 0) && !isUnsure ? true : undefined });
    if (isMore || isUnsure) search(calendar.dayStart(Math.min(end, wanted)));
    span.to = Math.max(span.from, calendar.dayStart(end));
    held.clear();
  }

  /** The app may not search all posts: the last 7 days come from the other search, the rest is a gap. False when nothing is left to read. */
  private async withoutArchive(s: XStream, span: XSpan, refused: Error): Promise<boolean> {
    const cut = Math.min(span.to, this.days(s).dayAfter(this.start - X_RECENT_MS));
    if (span.from < cut) {
      await this.run.setAside({ item: span.gap ?? `gap/${s}/${span.from}/${cut}`, part: s }, codeError('x_gap', `Posts from ${new Date(span.from).toISOString().slice(0, 10)} to ${new Date(cut).toISOString().slice(0, 10)} may be missing. ${refused.message}`));
      span.from = cut;
      delete span.gap;
    }
    span.by = 'recent';
    return span.from < span.to;
  }

  /** Brings the pages of all days from `downTo` on to what X shows of them, the newest first, and takes them off the span. `isWhole`: X gave all of them. */
  private async finish(s: XStream, span: XSpan, held: Map<string, XPost>, downTo: number, isWhole = true): Promise<void> {
    const calendar = this.days(s);
    const days = new Map<string, XPost[]>();
    for (const post of held.values()) if (post.at >= downTo) {
      const day = calendar.key(post.at);
      const list = days.get(day);
      if (list) list.push(post); else days.set(day, [post]);
    }
    for (const day of Object.keys(this.at.get(s)!.days)) if (!days.has(day) && calendar.startOf(day) >= downTo && calendar.startOf(day) < span.to) days.set(day, []);
    // Further back only the pages tell of a day X lists nothing of any more. Behind X's reach that says nothing.
    if (isWhole && downTo < calendar.dayStart(this.start - LOOKBACK_DAYS[s] * DAY) && downTo < span.to) {
      const [first, last] = [calendar.key(downTo), calendar.key(span.to - 1)];
      for (const day of await this.daysMade(s)) if (day >= first && day <= last && !days.has(day) && calendar.startOf(day) >= downTo) days.set(day, []);
    }
    for (const day of [...days.keys()].sort().reverse()) {
      const posts = days.get(day)!;
      await this.saveDay(s, day, posts, { isPartial: isWhole ? false : undefined });
      for (const post of posts) held.delete(post.id);
      span.above += posts.length;
      // What is new above a part of the timeline that still waits brings that part closer to X's reach.
      if (!span.by) for (const other of this.at.get(s)!.todo) if (other !== span && !other.by && other.to <= calendar.startOf(day)) other.above += posts.filter(post => post.at >= (span.seen ?? 0)).length;
      span.to = Math.max(downTo, calendar.startOf(day));
      await this.keepSometimes();
    }
    span.to = downTo;
  }

  /** `isPartial` undefined: as it was. */
  private async saveDay(s: XStream, day: string, listed: readonly XPost[], { isPartial, isAgain = false }: { isPartial: boolean | undefined; isAgain?: boolean }): Promise<void> {
    const position = this.at.get(s)!;
    const calendar = this.days(s);
    const { signal } = this.run;
    const before = await this.known(s, day);
    // A mention of oneself counts to X's reach, and has its place among the posts.
    const posts = new Map(listed.filter(post => s === 'posts' || post.author !== this.account.id).map(post => [post.id, post]));
    const older = new Set(listed.flatMap(post => post.versions));
    const missing = (before?.ids ?? []).filter(id => !posts.has(id) && !older.has(id));
    if (missing.length) {
      const { found, gone } = await this.api.posts(missing, { signal });
      if (missing.some(id => !found.has(id) && !gone.has(id))) return this.leaveDay(s, day);
      const newer: string[] = [];
      for (const post of found.values()) {
        const newest = post.versions.at(-1)!;
        if (newest === post.id) posts.set(post.id, post); else if (!posts.has(newest)) newer.push(newest);
      }
      if (newer.length) {
        const latest = await this.api.posts(newer, { signal });
        if (newer.some(id => !latest.found.has(id) && !latest.gone.has(id))) return this.leaveDay(s, day);
        for (const post of latest.found.values()) posts.set(post.id, post);
      }
    }
    const pagesBefore = before?.pages ?? 0;
    if (!posts.size) {
      if (await this.dropPages(s, day, 1, pagesBefore)) delete position.days[day]; else before!.isOpen = true;
      return;
    }
    const sorted = [...posts.values()].sort((a, b) => a.at - b.at || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    const partly = isPartial ?? before?.isPartial === true;
    const print = xDayPrint(sorted, partly);
    const numbers = xNumbersPrint(sorted);
    position.oldest = Math.min(position.oldest ?? Infinity, calendar.startOf(day));
    const isSame = !isAgain && before?.print === print;
    if (isSame && !this.looking.has(s)) return;
    // Somebody else's post shown beside them can go or change while they stay as they are.
    const { others, isSure } = await this.othersOf(sorted);
    const shown = xDayPrint([...others.values()].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1)));
    if (isSame && before.numbers === numbers && (before.others === shown || !isSure)) return;
    await this.knowPeople([...sorted, ...others.values()].map(post => post.author));
    const users = new Map(Object.entries(this.people).flatMap(([id, { user }]) => user ? [[id, user] as const] : []));
    const pages = renderXDay({ account: this.account, stream: s, day, zones: calendar, posts: sorted, others, users, isPartial: partly });
    // A page the brain refuses is set aside by the store, and `readAside` makes it again.
    let isOpen = false;
    for (const { item, path, markdown } of pages) {
      const { status } = await this.run.savePage({ item, path, markdown: connectorRender(markdown, { path }), private: true, part: s });
      this.settled.add(item);
      if (status === 'refused') isOpen = true;
    }
    // The posts of a part that is no longer needed stand in the parts before it, so it goes only once those are saved.
    if (!isOpen) isOpen = !await this.dropPages(s, day, pages.length + 1, pagesBefore);
    position.days[day] = { print, numbers, others: shown, ids: sorted.map(post => post.id), pages: isOpen ? Math.max(pages.length, pagesBefore) : pages.length, ...(partly ? { isPartial: true as const } : {}), ...(isOpen ? { isOpen: true as const } : {}) };
  }

  private async leaveDay(s: XStream, day: string): Promise<void> {
    this.settled.add(xDayItem(s, day));
    await this.run.setAside({ item: xDayItem(s, day), part: s }, codeError('x_incomplete', 'X didn\'t say what became of a post that was there before, so the day stays as it is.'));
    this.at.get(s)!.days[day]!.isOpen = true;
  }

  /** One that somebody wrote on stays with that alone. */
  private dropPage(s: XStream, day: string, part: number) {
    const { item, path, markdown } = emptiedXPage(this.account, s, day, this.days(s), part);
    return this.run.deletePage(item, 'read_empty', { item, path, markdown, private: true, part: s });
  }

  /** False when the brain didn't take one away, which is then set aside. */
  private async dropPages(s: XStream, day: string, first: number, last: number): Promise<boolean> {
    let isDone = true;
    for (let i = first; i <= last; i++) {
      const item = xDayItem(s, day, i);
      const gone = await this.dropPage(s, day, i);
      this.settled.add(item);
      if (gone.status !== 'refused') continue;
      isDone = false;
      await this.run.setAside({ item, part: s }, codeError(gone.code, gone.message));
    }
    return isDone;
  }

  /** What the posts answer, quote or repost. One X doesn't show is left out. `isSure`: X said of each whether it is there. */
  private async othersOf(posts: readonly XPost[]): Promise<{ others: Map<string, XPost>; isSure: boolean }> {
    const here = new Map(posts.map(post => [post.id, post]));
    const ids = [...new Set(posts.flatMap(post => post.refs.map(ref => ref.id)))];
    const { found, gone } = await this.api.posts(ids.filter(id => !here.has(id)), { signal: this.run.signal });
    for (const id of ids) if (here.has(id)) found.set(id, here.get(id)!);
    return { others: found, isSure: ids.every(id => found.has(id) || gone.has(id)) };
  }

  private async knowPeople(ids: readonly string[]): Promise<void> {
    const unknown = [...new Set(ids)].filter(id => id !== this.account.id && !(this.people[id] && this.start - this.people[id].at < PEOPLE_MAX_AGE_MS));
    const users = await this.api.users(unknown, { signal: this.run.signal });
    for (const id of unknown) this.people[id] = { at: this.start, user: users.get(id) ?? this.people[id]?.user ?? null };
  }

  /** Days and gaps set aside whose time has come. */
  private async readAside(): Promise<void> {
    const days = new Map<string, AsideItem[]>();
    for (const aside of this.run.aside()) {
      const [kind, first, from, to] = aside.item.split('/');
      const position = this.at.get((kind === 'gap' ? first : kind) as XStream);
      if (!position) continue;
      if (kind !== 'gap') days.set(`${kind}/${first}`, [...days.get(`${kind}/${first}`) ?? [], aside]);
      else if (!position.todo.some(span => span.gap === aside.item)) position.todo.push({ from: Number(from), to: Number(to), above: 0, by: 'archive', gap: aside.item });
    }
    for (const [key, parts] of days) {
      const [s, day] = key.split('/') as [XStream, string];
      this.settled.clear();
      const isMade = await this.readDayAgain(s, day);
      // Every part waits as long as its day, or the day would be read again with each run.
      for (const { item, code, message } of parts) if (!this.settled.has(item)) {
        if (isMade && (await this.dropPage(s, day, Number(item.split('/')[2] ?? 1))).status !== 'refused') continue;
        await this.run.setAside({ item, part: s }, codeError(code, message));
      }
    }
  }

  /** True when the day is what it should be. */
  private async readDayAgain(s: XStream, day: string): Promise<boolean> {
    const { days } = this.at.get(s)!;
    const calendar = this.days(s);
    const from = calendar.startOf(day);
    // A timeline may no longer reach the day and says nothing of it. Where the posts of the page are known, what is missing is asked for by its ID; otherwise only a search will do.
    // A page alone doesn't say what it should have: one that the brain accepted and then couldn't write may be why the day is here.
    const isKnown = !!(await this.known(s, day))?.print;
    const by = isKnown && (from >= this.start - LOOKBACK_DAYS[s] * DAY || !this.mayUseArchive) ? undefined : isKnown || from < this.start - X_RECENT_MS ? 'archive' : 'recent';
    const span: XSpan = { from, to: Math.min(this.start, calendar.dayAfter(from)), above: 0, ...(by ? { by } : {}) };
    const posts: XPost[] = [];
    const pages = new Set<string>();
    let next: string | null = null;
    for (;;) {
      try {
        const page: XPage = await this.page(s, span, { from: span.from, to: span.to, next });
        posts.push(...page.posts.filter(post => post.at >= span.from && post.at < span.to));
        next = page.next;
        if (!next) break;
        if (pages.has(next)) throw samePage();
        pages.add(next);
      } catch (error) {
        if (!(error instanceof XArchiveRefusedError)) throw error;
        this.mayUseArchive = false;
        if (!isKnown) return false;
        delete span.by;
        next = null;
      }
    }
    if (!isKnown && !posts.length) return false;
    await this.saveDay(s, day, posts, { isPartial: undefined, isAgain: true });
    return !days[day]?.isOpen;
  }

  /** Days that won't be looked at again. What is still to read keeps its own, and so does a day set aside. */
  private forgetOldDays(s: XStream): void {
    const position = this.at.get(s)!;
    const calendar = this.days(s);
    const from = calendar.dayStart(this.start - (LOOKBACK_DAYS[s] + 1) * DAY);
    for (const day of Object.keys(position.days)) {
      const start = calendar.startOf(day);
      if (start < from && !position.days[day]!.isOpen && !position.todo.some(span => start >= calendar.dayStart(span.from) && start < span.to)) delete position.days[day];
    }
  }

  private async keepSometimes(): Promise<void> { if (this.now() - this.keptAt >= KEEP_EVERY_MS) await this.keep(); }

  private async keep(): Promise<void> {
    for (const [s, position] of this.at) await this.run.keep(position, s);
    for (const [id, { at }] of Object.entries(this.people)) if (this.start - at >= PEOPLE_MAX_AGE_MS) delete this.people[id];
    await this.run.keep(this.people, 'people');
    this.keptAt = this.now();
  }
}

const earliestOf = (posts: ReadonlyMap<string, XPost>) => [...posts.values()].reduce((min, post) => Math.min(min, post.at), Infinity);
