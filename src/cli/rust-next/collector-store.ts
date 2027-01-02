/**
 * The `CollectorStore` of the opt-in rust-next engine. The engine saves, restores and deletes the pages, as for everybody else; what it has no place for
 * stands in three files beside the brain (`collector-settings.ts`). A page is an item's when the collector made it for the item, wherever it was moved to.
 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { sanitizeForJsonb } from '../../core/batch-rows.ts';
import type { GBrainConfig } from '../../core/config.ts';
import { isByConnector, pageWithoutMarks, withItem, withoutItsItem, withoutMarks } from '../../core/connectors/collector-page.ts';
import { classifyConnectorError } from '../../core/connectors/item-holds.ts';
import { withLabels } from '../../core/connectors/owner-labels.ts';
import {
  CollectorAccountTakenError, collectorStopOf, CollectorStoppedError, isGoodRun, olderItemsAfter, pageProblem, putAside,
  type AdditionOutcome, type AsideItem, type CollectorAccount, type CollectorAddition, type CollectorEnd, type CollectorPage, type CollectorRun, type CollectorRunResult, type CollectorSettings,
  type CollectorSource, type CollectorSourceSpec, type CollectorStatus, type CollectorStop, type CollectorStore, type DeletionProof, type PageDeleted, type PageSaved, type SavedItem, type TextAdded,
} from '../../core/connectors/saving.ts';
import { asRendered, isSomebodysToo, ownTextBeside, renderedParts, withOwnTextSection } from '../../core/google/own-text.ts';
import { parseMarkdown, serializeMarkdown, type ParsedMarkdown } from '../../core/markdown.ts';
import { OperationError } from '../../core/ops/contract.ts';
import { acquirePageLock, type PageLockHandle } from '../../core/page-lock.ts';
import { isWriteRequestId } from '../../core/persistence/types.ts';
import {
  beginCollector, collectorFile, collectorIds, collectorsDir, collectorSources, collectorState, madeOf, openCollectorItems, shortHash, writeCollectorFile, writeCollectorState,
  type CollectorFile, type CollectorItem, type CollectorItems, type CollectorState, type Made,
} from '../../core/rust-next/collector-settings.ts';
import { purgedItem, textOfDeleted, type DeletedThere } from '../../core/rust-next/google-settings.ts';
import { slugifyPath } from '../../core/sync.ts';
import { ask, rustNextConfig, type RustNextConfig } from './client.ts';
import { runRustNextCommand } from './save.ts';
import { all, leftBehind, MOVE_AGAIN, newSource } from './sources.ts';

const WRITE_OUT_MS = 10_000;
const ALIVE_MS = 60_000;
/** So often a write is made again when somebody else changed the page meanwhile. */
const TRIES = 5;
/** So many texts the collector made for an item are known by their hashes: the last ones, in case the brain never got some of them. */
const MADE_MOST = 5;
const IN_CONFLICT = 'Git has another version of this page.';
const LOST: CollectorStop = { reason: 'lock_lost', message: 'Another run took over this account.' };
/** So many requests that were given up are known. */
const GIVEN_UP_MOST = 200;
/** They are about the brain and not about one item. */
const OF_THE_BRAIN = new Set(['internal_error', 'config_error', 'rust_engine_starting', 'unknown_source', 'source_not_found', 'permission_denied', 'storage_error']);

type Work = (run: CollectorRun) => Promise<CollectorEnd | void>;
type Params = Record<string, unknown>;
interface StoredPage { slug: string; content: string; revision: string; deleted?: boolean }
interface Saved extends Params { revision?: string; noop?: boolean; state?: string }
interface SavedText { title: string; frontmatter: Record<string, unknown>; truth: string; deleted: boolean }
type Of = { item: string; part?: string; isText?: true };
type Refused = PageSaved & { status: 'refused' };
type Run = (command: string, params: Params) => Promise<Params>;

export const collectorLockName = ({ service, id }: CollectorAccount) => `collector:${service}:${id}`;
const sourceOf = (id: string, { account, settings }: CollectorFile, { open, readers }: { open: boolean; readers: string[] }): CollectorSource => ({ id, account, ownerOnly: !open && readers.length === 0, settings });

export class RustCollectorStore implements CollectorStore {
  readonly engine = 'rust-next' as const;
  private readonly config: RustNextConfig;

  constructor(private readonly gbrain: GBrainConfig, private readonly options: { /** Forgets how far it has read. */ full?: boolean } = {}) { this.config = rustNextConfig(gbrain); }

  async openSource(spec: CollectorSourceSpec): Promise<CollectorSource> {
    const { account } = spec;
    if (!/^[a-z][a-z0-9-]{0,22}$/.test(account.service)) throw new Error('The name of a service is up to 23 lower-case letters, digits and hyphens.');
    if (pageProblem({ item: account.id, path: 'a.md' })) throw new Error(`The ID of this ${account.service} account is empty, too long or has control characters.`);
    const known = await this.known(spec);
    if (known) return known;
    const lock = await acquirePageLock(`open:${account.service}`, { lockRoot: collectorsDir(this.config.dir), timeoutMs: 10_000, pollMs: 100 });
    if (!lock) throw new OperationError('internal_error', `Another gbrain is making a source for ${account.service} now.`, 'Try again in a moment.');
    try { return await this.known(spec) ?? await this.add(spec); } finally { await lock.release(); }
  }

  private async known({ account, sourceId }: CollectorSourceSpec): Promise<CollectorSource | null> {
    const there = new Map((await all(this.config)).map(source => [source.id, source]));
    const mine = collectorIds(this.config.dir).filter(id => there.has(id)).map(id => ({ id, file: collectorFile(this.config.dir, id)! }))
      .filter(({ file }) => file.account.service === account.service && file.account.id === account.id);
    const row = mine.find(({ id }) => !there.get(id)!.archived) ?? mine[0];
    if (!row) return null;
    if (sourceId && sourceId !== row.id) throw new CollectorAccountTakenError(row.id, account.service);
    if (there.get(row.id)!.archived) throw new OperationError('invalid_params', `The source ${row.id} collects this ${account.service} account and is archived.`, `To collect again: gbrain sources restore ${row.id}`);
    return sourceOf(row.id, row.file, there.get(row.id)!);
  }

  private async add(spec: CollectorSourceSpec): Promise<CollectorSource> {
    const { service } = spec.account;
    const left = (await leftBehind(this.gbrain, this.config, await all(this.config))).find(source => source.service === service && source.account === spec.account.id);
    if (left) throw new OperationError('invalid_params', `The source ${left.id} has the pages of this ${service} account, and this brain was moved before gbrain could take the account along.`, `Nothing was made. ${MOVE_AGAIN}.`);
    const isTaken = async (id: string) => (await all(this.config)).some(source => source.id === id);
    if (spec.sourceId && await isTaken(spec.sourceId)) throw new OperationError('invalid_params', `${spec.sourceId} is a source already, and not one of ${service}.`, 'Nothing was made. Choose another name.');
    const id = spec.sourceId ?? (await isTaken(service) ? `${service}-${randomUUID().slice(0, 8)}` : service);
    // First its files: a source that broke off here is none yet, and is made anew.
    beginCollector(this.config.dir, id, { account: spec.account, settings: spec.settings ?? {}, ...(spec.name ? { name: spec.name } : {}) });
    await newSource(this.config, id);
    return this.source(id);
  }

  async source(id: string): Promise<CollectorSource> {
    const row = (await all(this.config)).find(source => source.id === id), file = collectorFile(this.config.dir, id);
    if (!row || row.archived || !file) throw new Error(`The source ${id} is ${row?.archived ? 'archived' : 'gone'}.`);
    return sourceOf(id, file, row);
  }

  async sources(service?: string): Promise<CollectorSource[]> {
    return collectorSources(this.config.dir, await all(this.config)).map(row => sourceOf(row.id, collectorFile(this.config.dir, row.id)!, row))
      .filter(source => !service || source.account.service === service).sort((a, b) => a.id < b.id ? -1 : 1);
  }

  async configure({ id }: CollectorSource, settings: CollectorSettings): Promise<CollectorSource> {
    await this.source(id);
    writeCollectorFile(this.config.dir, id, { ...collectorFile(this.config.dir, id)!, settings });
    return this.source(id);
  }

  /** The same while it has no page and no run is about to make one. Otherwise null, and nothing is changed. */
  async configureEmpty(source: CollectorSource, settings: CollectorSettings): Promise<CollectorSource | null> {
    const lock = await acquirePageLock(collectorLockName(source.account), { lockRoot: collectorsDir(this.config.dir) });
    if (!lock) return null;
    try {
      const { all, isLost } = openCollectorItems(this.config.dir, source.id);
      return all.size || isLost ? null : await this.configure(source, settings);
    } finally { await lock.release(); }
  }

  async status({ id }: CollectorSource): Promise<CollectorStatus> {
    await this.source(id);
    const { last_good_at: lastGoodAt, last_run: lastRun, older_items: olderItems = null } = collectorState(this.config.dir, id);
    return { lastGoodAt, lastRun, olderItems };
  }

  async withAccount({ id }: CollectorSource, work: Work, { signal }: { signal?: AbortSignal } = {}): Promise<CollectorRunResult> {
    const source = await this.source(id);
    const now = Date.now();
    const result: CollectorRunResult = { sourceId: id, startedAt: now, finishedAt: now, saved: 0, unchanged: 0, deleted: 0, pending: 0, refused: 0, aside: 0, more: false, stopped: null };
    const lock = await acquirePageLock(collectorLockName(source.account), { lockRoot: collectorsDir(this.config.dir) });
    if (!lock) return { ...result, stopped: { reason: 'busy', message: `Another run is reading this ${source.account.service} account.` } };
    const alive = setInterval(() => { void lock.refresh(); }, ALIVE_MS);
    try { await new RustRun(this.gbrain, this.config, source, lock, result, signal, !!this.options.full).go(work); } finally { clearInterval(alive); await lock.release(); }
    return result;
  }
}

const same = (a: ParsedMarkdown, b: ParsedMarkdown) => isDeepStrictEqual(
  [a.frontmatter, a.compiled_truth, a.timeline, a.title, a.type, [...a.tags].sort()], [b.frontmatter, b.compiled_truth, b.timeline, b.title, b.type, [...b.tags].sort()]);
const textOf = (page: ParsedMarkdown) => serializeMarkdown(page.frontmatter, page.compiled_truth, page.timeline, { type: page.type, title: page.title, tags: page.tags });
const isConflict = (error: unknown) => error instanceof OperationError && ['revision_conflict', 'page_exists', 'changed_meanwhile'].includes(error.code);

/** One run over one account, whose lock is held. */
class RustRun {
  private readonly lost = new AbortController();
  private readonly signal: AbortSignal;
  private readonly state: CollectorState;
  private readonly items: CollectorItems;
  private readonly aside: Map<string, AsideItem>;
  private readonly positions: Map<string, string>;
  private writtenOut = Date.now();
  /** One call at a time, whatever a collector sends at once. */
  private last: Promise<unknown> = Promise.resolve();
  private over = false;
  /** Where the item's page is by its header, as at the first question for one whose name shows something else. */
  private named: Map<string, string> | undefined;

  constructor(private readonly gbrain: GBrainConfig, private readonly config: RustNextConfig, private readonly source: CollectorSource, private readonly lock: PageLockHandle,
    private readonly result: CollectorRunResult, signal: AbortSignal | undefined, full: boolean) {
    this.signal = AbortSignal.any([...(signal ? [signal] : []), this.lost.signal]);
    this.state = collectorState(config.dir, source.id);
    this.items = openCollectorItems(config.dir, source.id);
    this.aside = new Map(this.state.aside.map(item => [item.item, item]));
    this.positions = new Map(full ? [] : Object.entries(this.state.positions));
  }

  async go(work: Work): Promise<void> {
    const { result } = this;
    let fault: { error: unknown } | null = null;
    try {
      if (this.items.isLost) this.items.fill((await this.namingItems()).map(({ slug, item, part }) => ({ item, slug, ...(part === undefined ? {} : { part }), made: [] })));
      await this.takeBack();
      const end = await work(this.face());
      await this.last.catch(() => undefined);
      result.more = end?.more ?? false;
      if (end?.upToDate) result.upToDate = true;
      result.stopped = end?.stopped ?? null;
    } catch (error) {
      await this.last.catch(() => undefined);
      const stop = collectorStopOf(error, this.signal);
      if (!stop) fault = { error };
      result.stopped = stop ?? { reason: 'failing', message: error instanceof Error ? error.message : String(error) };
    }
    this.over = true;
    if (this.signal.aborted && !fault) result.stopped = this.accountLost() ? LOST : result.stopped ?? collectorStopOf(null, this.signal);
    result.finishedAt = Date.now();
    result.aside = this.aside.size;
    if (result.stopped?.reason === 'lock_lost') return;
    this.state.last_run = { ...result, stopped: result.stopped && { ...result.stopped, message: sanitizeForJsonb(result.stopped.message.slice(0, 500)) } };
    if (isGoodRun(result)) this.state.last_good_at = result.finishedAt;
    this.state.older_items = olderItemsAfter(result, this.state.older_items);
    try { this.writeOut(); } catch (failed) {
      if (collectorStopOf(failed)?.reason === 'lock_lost') result.stopped = LOST;
      else if (!fault) throw failed;
      else process.stderr.write(`[collector] ${this.source.id}: what this run kept last couldn't be written: ${failed instanceof Error ? failed.message : String(failed)}\n`);
    }
    if (fault) throw fault.error;
  }

  private writeOut(): void {
    if (!this.lock.held()) this.lost.abort(new CollectorStoppedError(LOST));
    if (this.accountLost()) throw new CollectorStoppedError(LOST);
    writeCollectorState(this.config.dir, this.source.id, { ...this.state, positions: Object.fromEntries(this.positions), aside: [...this.aside.values()] });
    this.writtenOut = Date.now();
  }

  private face(): CollectorRun {
    const { positions, aside } = this;
    const queued = <T>(call: () => Promise<T>): Promise<T> => {
      const next = this.last.catch(() => undefined).then(() => {
        if (this.over) throw new Error('This run of the collector is over.');
        return call();
      });
      this.last = next;
      return next;
    };
    return {
      source: this.source,
      signal: this.signal,
      position<P>(part = '') { return JSON.parse(positions.get(part) ?? 'null') as P | null; },
      keep: (position, part = '') => queued(async () => {
        if (this.accountLost()) throw new CollectorStoppedError(LOST);
        const text = JSON.stringify(position ?? null);
        if (text === 'null') positions.delete(part); else positions.set(part, text);
        if (Date.now() - this.writtenOut >= WRITE_OUT_MS) this.writeOut();
      }),
      savePage: page => queued(() => this.savePage(page)),
      page: (item, asItStands) => queued(() => this.page(item, asItStands)),
      addText: addition => queued(() => this.addText(addition)),
      outcome: requestId => queued(() => this.outcomeOf(requestId)),
      deletePage: (item, proof) => queued(() => this.takeAway(item, proof)),
      items: part => this.savedItems(part),
      setAside: (item, error) => queued(async () => {
        this.check();
        const stop = collectorStopOf(error, this.signal);
        if (stop) throw new CollectorStoppedError(stop);
        const { code, message } = classifyConnectorError(error);
        const own = (error as { code?: unknown } | null)?.code;
        this.putAside(item, typeof own === 'string' ? own : code, message);
      }),
      aside: () => [...aside.values()].filter(({ tryAgainAt }) => tryAgainAt <= Date.now()),
    };
  }

  private accountLost(): boolean { return this.signal.aborted && collectorStopOf(null, this.signal)!.reason === 'lock_lost'; }

  /** Before every write: the run goes on, and the account is still its own. */
  private check(): void {
    if (!this.signal.aborted && !this.lock.held()) this.lost.abort(new CollectorStoppedError(LOST));
    if (this.signal.aborted) throw new CollectorStoppedError(collectorStopOf(null, this.signal)!);
  }

  private putAside({ item, part }: Of, code: string, message: string): AsideItem {
    const clean = (text: string) => sanitizeForJsonb(text.slice(0, 500));
    return putAside(this.aside, { item: clean(item), ...(part === undefined ? {} : { part: clean(part) }) }, clean(code), clean(message), Date.now());
  }
  private refuse(of: Of, code: string, message: string): Refused {
    this.result.refused++;
    if (!of.isText) this.putAside(of, code, message);
    return { status: 'refused', code, message };
  }
  /** Runs one item's write. What the engine says about this item alone sets it aside; anything else ends the run. */
  private async attempt<T>(of: Of, write: () => Promise<T>): Promise<T | Refused> {
    try { return await write(); } catch (error) {
      if (!(error instanceof OperationError) || OF_THE_BRAIN.has(error.code) || collectorStopOf(error, this.signal)) throw error;
      const { scope, code, message } = classifyConnectorError(error);
      if (scope !== 'item') throw error;
      return this.refuse(of, code, message);
    }
  }
  private forget(item: string): void { this.aside.delete(item); }

  private readonly run: Run = (command, params) => runRustNextCommand(this.gbrain, { local: true }, { program: 'gbrain', source: this.source.id }, command, { ...params, source_id: this.source.id });
  /** A write is known by its ID alone. */
  private ofWrite(command: string, request_id: string): Promise<Params> { return runRustNextCommand(this.gbrain, { local: true }, { program: 'gbrain', source: this.source.id }, command, { request_id }); }
  /** Writes only while the account is this run's. */
  private write(command: string, params: Params): Promise<Saved> {
    this.check();
    return this.run(command, { reason: `From ${this.source.account.service}`, ...params }) as Promise<Saved>;
  }
  private async get(slug: string): Promise<StoredPage | null> {
    try { return await this.run('get_page', { slug, include_content: true, include_deleted: true }) as unknown as StoredPage; } catch (error) {
      if (error instanceof OperationError && ['page_not_found', 'not_found'].includes(error.code)) return null;
      throw error;
    }
  }
  /** What the page said before, the newest first. `deleted`: then it was deleted, and what came next can be another page's. */
  private async *savedTexts(slug: string): AsyncGenerator<SavedText> {
    for (let back: number | null = 0; back !== null;) {
      const { texts, next } = (await ask(this.config, { op: 'saved_text', source: this.source.id, slug, back })).saved as
        { texts: SavedText[]; next: number | null };
      yield* texts;
      back = next;
    }
  }
  /** The collector made this page for the item. Saved without its header, as an agent may do, a page names no item any more: what it said before does. */
  private async isOf(page: StoredPage, item: string): Promise<boolean> {
    const now = parseMarkdown(page.content).frontmatter;
    if (isByConnector(now) && now.collector_item !== undefined) return now.collector_item === item;
    for await (const { frontmatter: was, deleted } of this.savedTexts(page.slug)) {
      if (deleted) return false;
      if (isByConnector(was) && was.collector_item !== undefined) return was.collector_item === item;
    }
    return false;
  }
  /** The page the collector made for the item, or has there still, deleted. */
  private async ownPage(item: string): Promise<StoredPage | null> {
    const slug = this.items.all.get(item)?.slug;
    const page = slug ? await this.get(slug) : null;
    if (!page || await this.isOf(page, item)) return page;
    // Somebody moved it and has another page under its name now.
    this.named ??= new Map((await this.namingItems()).map(({ item, slug }) => [item, slug]));
    const moved = this.named.has(item) ? await this.get(this.named.get(item)!) : null;
    return moved && await this.isOf(moved, item) ? moved : null;
  }
  /** The text of an item's page that was deleted before the brain was moved to this engine. */
  private async deletedBefore(item: string): Promise<string | undefined> {
    const slug = this.items.all.get(item)?.slug;
    if (!slug) return undefined;
    const { pages } = (await ask(this.config, { op: 'filled', source: this.source.id, of: ['collector_item'], with: ['ingested_via'], slug })).filled as { pages: Array<DeletedThere & { fields: Record<string, unknown> }> };
    const page = pages.find(({ text, fields }) => text && isByConnector(fields) && fields.collector_item === item);
    return page && textOfDeleted(page);
  }
  private async wasPurged(item: string): Promise<boolean> {
    return ((await ask(this.config, { op: 'purged', source: this.source.id, hashes: [purgedItem('collector_item', item, '')[0]] })).purged as boolean[])[0]!;
  }
  /** Every page a collector made here, the live ones last. */
  private async namingItems(): Promise<Array<SavedItem & { deleted: boolean }>> {
    const { pages } = (await ask(this.config, { op: 'filled', source: this.source.id, of: ['collector_item'], with: ['collector_part', 'ingested_via'] })).filled as
      { pages: Array<{ slug: string; deleted: boolean; fields: Record<string, unknown> }> };
    return pages.filter(({ fields }) => isByConnector(fields))
      .map(({ slug, deleted, fields }) => ({ item: String(fields.collector_item), slug, deleted, ...(typeof fields.collector_part === 'string' ? { part: fields.collector_part } : {}) }))
      .sort((a, b) => Number(b.deleted) - Number(a.deleted) || (a.slug < b.slug ? -1 : 1));
  }

  /** Before the brain gets it: a run that breaks off then still knows its own text. `save`: the write that takes it there, if it isn't there already. */
  private async note({ item, part, isText }: Of, slug: string, page: ParsedMarkdown, save?: string): Promise<void> {
    const before = this.items.all.get(item), made = madeOf(renderedParts(page)), isMade = (one: Made) => one.text === made.text && isDeepStrictEqual(one.fields, made.fields);
    const last = before?.slug === slug && (before.part ?? part) === part ? before.made.at(-1) : undefined;
    if (!save && last && isMade(last)) return;
    const by = save ? { save, ...(isText ? { adds: true as const } : {}) } : {};
    const all = [...(before?.made ?? []).filter(old => !isMade(old)), { ...made, ...by }];
    // Beside an edit that nobody has committed yet, the page can go back to the last text that is in Git, and each save after that can be held.
    let from = all.length - 1;
    if (all.length > MADE_MOST) for (from--; from > 0 && await this.isWaiting(all[from]!.save);) from--;
    this.items.set({ item, slug, ...(part === undefined ? {} : { part }), made: all.slice(Math.max(0, Math.min(from, all.length - MADE_MOST))) });
  }

  /**
   * What the collector last wrote on this page, as far as it is still known, of the page itself and its versions. A page that says what the collector wrote
   * before that was put back so by somebody: that is a correction.
   */
  private async lastMade(page: StoredPage, is: ParsedMarkdown, item: string, render?: ParsedMarkdown): Promise<{ sure: true; text: ParsedMarkdown } | null> {
    const made = this.items.all.get(item)?.made ?? [];
    if (!made.length) return null;
    const of = (text: Pick<ParsedMarkdown, 'compiled_truth' | 'title' | 'frontmatter'>, as?: number) => {
      const body = shortHash(renderedParts(text).text), ours = made.filter(one => one.text === body);
      if (!ours.length) return null;
      const fields = new Map([...renderedParts(text).fields].map(([key, value]) => [key, shortHash(value)])), all = new Set(fields.values());
      // One whose whole header is there tells more than one with its text alone, where somebody changed the header.
      const whole = as ?? made.findLastIndex(one => one.text === body && one.fields.every(field => all.has(field))), at = whole === -1 ? made.indexOf(ours[0]!) - 0.5 : whole;
      const known = new Set(whole === -1 ? ours.flatMap(one => one.fields) : made[whole]!.fields);
      // A field that is read back in another form, such as a date, counts as what it is on the page or in the new text.
      const inForm = (key: string) => [is, render].find(other => other && renderedParts(other).fields.has(key) && shortHash(renderedParts(other).fields.get(key)!) === fields.get(key))?.frontmatter[key];
      return { at, body, from: text, made: { sure: true as const, text: { ...is, compiled_truth: text.compiled_truth, title: known.has(fields.get('title')!) ? text.title : '',
        frontmatter: Object.fromEntries(Object.entries(text.frontmatter).filter(([key]) => !fields.has(key) || known.has(fields.get(key)!)).map(([key, value]) => [key, inForm(key) ?? value])) } } };
    };
    let last = of(is);
    if (last?.at !== made.length - 1) for await (const { title, frontmatter, truth } of this.savedTexts(page.slug)) {
      const found = of({ title, compiled_truth: truth, frontmatter });
      if (found && found.at > (last?.at ?? -1)) last = found;
      if (last?.at === made.length - 1) break;
    }
    // The engine keeps no version when only the header changes. A later text of the collector with other fields was there too when its write arrived.
    if (last) for (let at = made.length - 1; at > last.at; at--) {
      const { text, save } = made[at]!;
      if (text === last.body && (!save || await this.isHeld(save) === false)) return of(last.from, at)!.made;
    }
    return last && last.made;
  }

  /** The new text with what somebody else has on the page. The engine keeps the tables of facts and takes itself. */
  private async withTheirs(page: StoredPage, markdown: string, item: string): Promise<{ text: ParsedMarkdown; render: ParsedMarkdown }> {
    const was = parseMarkdown(page.content);
    const render = parseMarkdown(withLabels(markdown, was.frontmatter));
    const own = ownTextBeside(was, render, await this.lastMade(page, was, item, render));
    const dated = render.timeline.split('\n').filter(line => line.trim() && !was.timeline.includes(line.trim())).join('\n');
    return { render, text: { ...render, compiled_truth: withOwnTextSection(render.compiled_truth, own), tags: [...new Set([...render.tags, ...was.tags])], timeline: [dated, was.timeline].filter(Boolean).join('\n') } };
  }

  /** The page as it goes into the header and the folder, or why it can't. */
  private prepared(page: CollectorPage & { isText?: true }): { slug: string; markdown: string } | Refused {
    const slug = slugifyPath(page.path);
    const problem = pageProblem(page) ?? (slug.split('/').length === page.path.split('/').length ? null : { code: 'invalid_path', message: 'A part of the path has no letter or digit.' });
    if (problem) return this.refuse(page, problem.code, problem.message);
    const markdown = withItem({ ...page, markdown: pageWithoutMarks(page.markdown) }, this.source.account.service);
    return markdown === null ? this.refuse(page, 'invalid_page', 'The page has no header, or one that can\'t name its item.') : { slug, markdown };
  }

  /** What is under the name a new page would get: nothing, this item's page after all, or something else. */
  private async under(slug: string, item: string): Promise<'free' | 'taken' | StoredPage> {
    const page = await this.get(slug);
    return !page || page.slug !== slug ? 'free' : await this.isOf(page, item) ? page : 'taken';
  }

  /** Writes what `next` makes of the item's page, again when somebody else was quicker. */
  private async put(of: Of, slug: string, restores: boolean, requestId: string | undefined, next: (page: StoredPage | null) => Promise<{ text: ParsedMarkdown; made: ParsedMarkdown }>): Promise<PageSaved | { status: 'deleted'; slug: string }> {
    for (let tries = 1, restored = false; ; tries++) {
      let page = await this.ownPage(of.item);
      if (!page) {
        if (await this.wasPurged(of.item)) { this.forget(of.item); return { status: 'removed_by_owner' }; }
        const there = await this.under(slug, of.item);
        if (there === 'taken') return this.refuse(of, 'path_taken', `The page ${slug} shows something else.`);
        if (there !== 'free') page = there;
        const old = there === 'free' ? await this.deletedBefore(of.item) : undefined;
        if (old !== undefined) {
          if (!restores) return { status: 'deleted', slug };
          // As it was first, so that what somebody wrote on it is found beside the new text.
          const id = randomUUID();
          if ((await this.write('put_page', { slug, content: old, request_id: id, allow_empty: true })).state === 'conflict') { await this.giveUp(id); return this.refuse(of, 'write_conflict', IN_CONFLICT); }
          restored = true;
          page = await this.get(slug);
        }
      }
      if (page?.deleted) {
        if (!restores) return { status: 'deleted', slug: page.slug };
        await this.write('restore_page', { slug: page.slug });
        restored = true;
        page = await this.get(page.slug);
        if (!page || page.deleted) throw new OperationError('internal_error', `The deleted page ${slug} didn't come back.`, 'It is tried again with the next run.');
      }
      const { text, made } = await next(page);
      const name = page?.slug ?? slug;
      const answered = (status: 'saved' | 'unchanged') => { this.forget(of.item); this.result[status]++; return { status, slug: name }; };
      this.check();
      const isThere = page && !requestId && same(text, parseMarkdown(page.content)), id = requestId ?? randomUUID();
      await this.note(of, name, made, isThere ? undefined : id);
      if (isThere) return answered(restored ? 'saved' : 'unchanged');
      let saved: Saved;
      try {
        saved = await this.write('put_page', { slug: name, content: textOf(text), request_id: id, allow_shrink: true, allow_empty: true, ...(page ? { expected_revision: page.revision } : {}) });
      } catch (error) {
        if (!isConflict(error) || tries >= TRIES) throw error;
        continue;
      }
      if (saved.state === 'conflict') {
        await this.giveUp(id);
        return this.refuse(of, 'write_conflict', IN_CONFLICT);
      }
      return answered(!restored && page && (saved.noop || saved.revision === page.revision) ? 'unchanged' : 'saved');
    }
  }

  private async savePage(page: CollectorPage): Promise<PageSaved> {
    this.check();
    const ready = this.prepared(page);
    if ('status' in ready) return ready;
    return this.attempt(page, async () => await this.put(page, ready.slug, true, undefined, async there => {
      if (there) { const { text, render } = await this.withTheirs(there, ready.markdown, page.item); return { text, made: render }; }
      const text = parseMarkdown(ready.markdown);
      return { text, made: text };
    }) as PageSaved);
  }

  /** Afterwards the engine doesn't say any more that Git kept it out, so that is noted first. The page goes on from an older text then. */
  private async giveUp(requestId: string): Promise<void> {
    this.check();
    this.state.given_up = [...(this.state.given_up ?? []), requestId].slice(-GIVEN_UP_MOST);
    this.writeOut();
    for (const item of [...this.items.all.values()].filter(({ made }) => made.some(({ save }) => save === requestId))) this.items.set({ ...item, made: item.made.filter(({ save }) => save !== requestId) });
    await this.ofWrite('cancel_write_request', requestId);
  }
  /** Whether a text isn't known to be in Git, though it is meant to be. */
  private async isWaiting(requestId?: string): Promise<boolean> {
    const saved = requestId ? await this.savedAs(requestId) : null;
    return !saved || ['queued', 'superseded', 'conflict', 'undone'].includes(saved.persistence?.git_state ?? '');
  }
  /** Whether Git kept it out. Null: it never arrived here. */
  private async isHeld(requestId: string): Promise<boolean | null> {
    const saved = await this.savedAs(requestId);
    return saved && saved.state === 'conflict';
  }
  private async savedAs(requestId: string): Promise<{ state?: string; persistence?: { git_state?: string } } | null> {
    try {
      const saved = await this.ofWrite('get_write_request', requestId);
      return saved.source_id === this.source.id ? saved : null;
    } catch (error) {
      if (error instanceof OperationError && error.code === 'not_found') return null;
      throw error;
    }
  }
  /** What Git kept out after the save was answered: the item is asked for again in this run. An addition stays, for its collector asks what became of it. */
  private async takeBack(): Promise<void> {
    const { conflicts } = await this.run('list_write_conflicts', {}) as unknown as { conflicts: Array<{ pages: Array<{ slug: string }> }> };
    const slugs = new Set(conflicts.flatMap(({ pages }) => pages.map(({ slug }) => slug)));
    for (const { item, part, made, deletion } of [...this.items.all.values()].filter(({ slug }) => slugs.has(slug))) {
      for (const id of [...made.filter(({ adds }) => !adds).map(({ save }) => save), deletion]) {
        if (!id || !await this.isHeld(id)) continue;
        this.putAside({ item, part }, 'write_conflict', IN_CONFLICT).tryAgainAt = Date.now();
        await this.giveUp(id);
      }
    }
  }

  private async outcomeOf(requestId: string): Promise<AdditionOutcome> {
    if (!isWriteRequestId(requestId)) throw new TypeError('The request ID of an addition is a UUID.');
    if (this.state.given_up?.includes(requestId)) return 'ended';
    const isHeld = await this.isHeld(requestId);
    if (isHeld === null) return 'none';
    if (!isHeld) return 'committed';
    await this.giveUp(requestId);
    return 'ended';
  }

  /** One save: the page with the text at its end, and its head when there was none. The engine makes a save once for its request ID. */
  private async addText({ head, text, requestId, ...addition }: CollectorAddition): Promise<TextAdded> {
    const of = { ...addition, isText: true as const };
    this.check();
    const before = await this.outcomeOf(requestId);
    if (before === 'committed') {
      this.forget(of.item);
      this.result.unchanged++;
      return { status: 'unchanged', slug: (await this.ownPage(of.item))?.slug ?? slugifyPath(of.path) };
    }
    const ready = this.prepared({ ...of, markdown: head });
    if ('status' in ready) return ready;
    if (before === 'ended') return this.refuse(of, 'write_conflict', IN_CONFLICT);
    return this.attempt(of, async (): Promise<TextAdded> => {
      try {
        return await this.put(of, ready.slug, false, requestId, async there => {
          const was = parseMarkdown(!there ? ready.markdown : of.private ? withLabels(there.content, { visibility: 'private' }) : there.content);
          const whole = { ...was, compiled_truth: `${was.compiled_truth}${was.compiled_truth && !was.compiled_truth.endsWith('\n') ? '\n' : ''}${withoutMarks(text).trimEnd()}` };
          return { text: whole, made: whole };
        });
      } catch (error) {
        // The engine can have it and not have said so.
        if (!collectorStopOf(error, this.signal) && await this.outcomeOf(requestId) === 'committed') { this.forget(of.item); this.result.saved++; return { status: 'saved', slug: this.items.all.get(of.item)!.slug }; }
        throw error;
      }
    });
  }

  private async page(item: string, asItStands = false): Promise<string | null> {
    this.check();
    const page = await this.ownPage(item);
    if (!page || page.deleted) return null;
    const is = parseMarkdown(page.content);
    return textOf(asItStands ? is : asRendered(is, await this.lastMade(page, is, item)));
  }

  private async takeAway(item: string, proof: DeletionProof): Promise<PageDeleted> {
    if (proof !== 'service_deleted' && proof !== 'read_empty') throw new TypeError('A page is deleted only when the service said so.');
    this.check();
    return this.attempt({ item }, async (): Promise<PageDeleted> => {
      for (let tries = 1; ; tries++) {
        const page = await this.ownPage(item);
        if (!page || page.deleted) { this.forget(item); return { status: 'absent' }; }
        const is = parseMarkdown(page.content), last = await this.lastMade(page, is, item);
        if (isSomebodysToo(is, is.tags, last)) return await this.keepForNotes(item, page.slug, asRendered(is, last ?? 'page'));
        const request_id = randomUUID(), known = this.items.all.get(item);
        this.items.set({ made: [], ...known, item, slug: page.slug, deletion: request_id });
        try { await this.write('delete_page', { slug: page.slug, expected_revision: page.revision, request_id }); } catch (error) {
          if (!isConflict(error) || tries >= TRIES) throw error;
          continue;
        }
        this.forget(item);
        this.result.deleted++;
        return { status: 'deleted', slug: page.slug };
      }
    });
  }

  private async keepForNotes(item: string, slug: string, made: ParsedMarkdown): Promise<PageDeleted> {
    const { visibility } = made.frontmatter, part = made.frontmatter.collector_part ?? this.items.all.get(item)?.part;
    const saved = await this.savePage({ item, path: `${slug}.md`, markdown: textOf(withoutItsItem(made, this.source.account.service)), private: visibility === 'private', ...(typeof part === 'string' ? { part } : {}) });
    return saved.status === 'refused' ? saved : saved.status === 'removed_by_owner' ? { status: 'absent' } : { status: 'kept', slug };
  }

  private async *savedItems(part?: string): AsyncGenerator<SavedItem> {
    for (const { deleted, ...item } of await this.namingItems()) if (!deleted && (part === undefined || item.part === part)) yield item;
  }
}
