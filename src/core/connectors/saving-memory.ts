/**
 * A `CollectorStore` in memory, to test a collector without a database. It keeps the promises in `saving.ts`, and the
 * calls below the store's own stand for what happens around a collector: an owner who shares or removes, a brain that
 * refuses, a lock that is lost, an older copy that is put back.
 */
import { randomUUID } from 'node:crypto';
import {
  CollectorAccountTakenError, collectorStopOf, CollectorStoppedError, endOf, isGoodRun, newestAfter, olderItemsAfter, pageProblem, putAside,
  type AdditionOutcome, type AsideItem, type CollectorAccount, type CollectorRun, type CollectorRunResult, type CollectorSource, type CollectorStatus, type CollectorStore, type PageSaved,
} from './saving.ts';

export interface MemoryPage { slug: string; item: string; part?: string; markdown: string; private: boolean }

interface MemorySource {
  source: CollectorSource;
  pages: Map<string, MemoryPage>;
  positions: Map<string, string>;
  aside: Map<string, AsideItem>;
  requests: Map<string, { slug: string; outcome: Exclude<AdditionOutcome, 'none'> }>;
  removed: Set<string>;
  /** The pages deleted that can still be restored, by item. */
  deleted: Map<string, string>;
  status: CollectorStatus;
}

const accountKey = (account: CollectorAccount) => JSON.stringify([account.service, account.id]);

export class MemoryCollectorStore implements CollectorStore {
  readonly engine = 'memory';
  private accounts = new Map<string, MemorySource>();
  private readonly running = new Map<string, AbortController>();
  private readonly refusals = new Map<string, { code: string; message: string }>();
  private waiting: Array<() => void> | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  async openSource(spec: Parameters<CollectorStore['openSource']>[0]): Promise<CollectorSource> {
    const known = this.accounts.get(accountKey(spec.account));
    if (known) {
      if (spec.sourceId && spec.sourceId !== known.source.id) throw new CollectorAccountTakenError(known.source.id, spec.account.service);
      return { ...known.source };
    }
    const taken = (id: string) => [...this.accounts.values()].some(s => s.source.id === id);
    const id = spec.sourceId ?? (taken(spec.account.service) ? `${spec.account.service}-${randomUUID().slice(0, 8)}` : spec.account.service);
    if (taken(id)) throw new Error(`The source ${id} exists and belongs to something else.`);
    const source = { id, account: { ...spec.account }, ownerOnly: spec.ownerOnly, settings: structuredClone(spec.settings ?? {}) };
    this.accounts.set(accountKey(spec.account), { source, pages: new Map(), positions: new Map(), aside: new Map(), requests: new Map(), removed: new Set(), deleted: new Map(), status: { lastGoodAt: null, lastRun: null, olderItems: null, newestAt: null } });
    return { ...source };
  }

  async sources(service?: string): Promise<CollectorSource[]> {
    return [...this.accounts.values()].filter(s => !service || s.source.account.service === service).map(s => ({ ...s.source }));
  }

  async configure(source: CollectorSource, settings: CollectorSource['settings']): Promise<CollectorSource> {
    const own = this.of(source).source;
    own.settings = structuredClone(settings);
    return { ...own };
  }

  async status(source: CollectorSource): Promise<CollectorStatus> { return structuredClone(this.of(source).status); }

  async withAccount(source: CollectorSource, work: Parameters<CollectorStore['withAccount']>[1], opts: { signal?: AbortSignal } = {}): Promise<CollectorRunResult> {
    const own = this.of(source);
    const key = accountKey(source.account);
    const result: CollectorRunResult = { sourceId: source.id, startedAt: this.now(), finishedAt: this.now(), saved: 0, unchanged: 0, deleted: 0, pending: 0, refused: 0, aside: own.aside.size, more: false, stopped: null };
    if (this.running.has(key)) return { ...result, stopped: { reason: 'busy', message: `Another run is reading this ${source.account.service} account.` } };
    const lock = new AbortController();
    this.running.set(key, lock);
    const signal = opts.signal ? AbortSignal.any([opts.signal, lock.signal]) : lock.signal;
    let failure: unknown;
    try {
      const end = await work(this.run(own, signal, result));
      Object.assign(result, endOf(end));
      result.stopped = end?.stopped ?? (signal.aborted ? collectorStopOf(null, signal) : null);
    } catch (error) {
      result.stopped = collectorStopOf(error, signal) ?? { reason: 'failing', message: error instanceof Error ? error.message : String(error) };
      if (!collectorStopOf(error, signal)) failure = error;
    } finally {
      if (this.running.get(key) === lock) this.running.delete(key);
    }
    result.finishedAt = this.now();
    result.aside = own.aside.size;
    own.status = { lastGoodAt: isGoodRun(result) ? result.finishedAt : own.status.lastGoodAt, lastRun: structuredClone(result), olderItems: olderItemsAfter(result, own.status.olderItems), newestAt: newestAfter(result, own.status.newestAt) };
    if (failure !== undefined) throw failure;
    return result;
  }

  private run(own: MemorySource, signal: AbortSignal, result: CollectorRunResult): CollectorRun {
    const check = () => { if (signal.aborted) throw new CollectorStoppedError(collectorStopOf(null, signal)!); };
    const kept = new Map(own.positions);
    const put = (page: MemoryPage) => { own.pages.set(page.item, page); own.deleted.delete(page.item); };
    const remember = (item: string, part: string | undefined, code: string, message: string) => { putAside(own.aside, { item, part }, code, message, this.now()); };
    const write = (page: Omit<MemoryPage, 'slug'> & { path: string }, added?: string): PageSaved => {
      check();
      const problem = pageProblem(page) ?? this.refusals.get(page.item);
      const { path, ...rest } = page;
      const there = own.pages.get(page.item);
      const slug = there?.slug ?? path.slice(0, -3).toLowerCase();
      const taken = !there && [...own.pages.values()].some(p => p.slug === slug);
      const refusal = problem ?? (taken ? { code: 'path_taken', message: `The page ${slug} shows something else.` } : null);
      if (refusal) {
        if (added === undefined) remember(page.item, page.part, refusal.code, refusal.message);
        result.refused++;
        return { status: 'refused', ...refusal };
      }
      own.aside.delete(page.item);
      if (own.removed.has(page.item)) return { status: 'removed_by_owner' };
      if (added === undefined && there?.markdown === page.markdown && there.private === page.private) { result.unchanged++; return { status: 'unchanged', slug }; }
      const save = () => put({ ...rest, slug, markdown: added === undefined ? page.markdown : (own.pages.get(page.item)?.markdown ?? page.markdown) + added });
      if (this.waiting) { this.waiting.push(save); result.pending++; return { status: 'pending', slug }; }
      save();
      result.saved++;
      return { status: 'saved', slug };
    };
    return {
      source: { ...own.source },
      signal,
      position<P>(part = '') { return JSON.parse(kept.get(part) ?? 'null') as P | null; },
      keep: async (position, part = '') => {
        const stop = signal.aborted ? collectorStopOf(null, signal)! : null;
        if (stop?.reason === 'lock_lost') throw new CollectorStoppedError(stop);
        const text = JSON.stringify(position ?? null);
        kept.set(part, text);
        const put = () => { if (text === 'null') own.positions.delete(part); else own.positions.set(part, text); };
        if (this.waiting?.length) this.waiting.push(put); else put();
      },
      savePage: async page => write({ item: page.item, path: page.path, markdown: page.markdown, private: page.private, ...(page.part === undefined ? {} : { part: page.part }) }),
      page: async item => {
        check();
        if (this.waiting?.length) throw new CollectorStoppedError({ reason: 'run_limit', message: 'Accepted saves are still pending.' });
        return own.pages.get(item)?.markdown ?? null;
      },
      addText: async addition => {
        check();
        const known = own.requests.get(addition.requestId);
        if (known && known.outcome !== 'ended') return { status: known.outcome === 'pending' ? 'pending' : 'unchanged', slug: known.slug };
        const deleted = own.deleted.get(addition.item);
        if (deleted) return { status: 'deleted', slug: deleted };
        const saved = write({ item: addition.item, path: addition.path, markdown: addition.head, private: addition.private, ...(addition.part === undefined ? {} : { part: addition.part }) }, addition.text);
        if (saved.status === 'saved' || saved.status === 'pending') {
          const request = { slug: saved.slug, outcome: saved.status === 'pending' ? 'pending' as const : 'committed' as const };
          own.requests.set(addition.requestId, request);
          this.waiting?.push(() => own.requests.set(addition.requestId, { ...request, outcome: 'committed' }));
        } else if (saved.status === 'refused') own.requests.set(addition.requestId, { slug: '', outcome: 'ended' });
        return saved;
      },
      outcome: async requestId => own.requests.get(requestId)?.outcome ?? 'none',
      deletePage: async item => {
        check();
        own.aside.delete(item);
        const there = own.pages.get(item);
        if (!there) return { status: 'absent' };
        const take = () => { own.pages.delete(item); own.deleted.set(item, there.slug); };
        if (this.waiting) { this.waiting.push(take); result.pending++; return { status: 'pending', slug: there.slug }; }
        take();
        result.deleted++;
        return { status: 'deleted', slug: there.slug };
      },
      items: async function* (part) {
        for (const page of [...own.pages.values()]) if (part === undefined || page.part === part) yield { item: page.item, slug: page.slug, ...(page.part === undefined ? {} : { part: page.part }) };
      },
      setAside: async ({ item, part }, error) => {
        check();
        const stop = collectorStopOf(error, signal);
        if (stop) throw new CollectorStoppedError(stop);
        const code = (error as { code?: unknown } | null)?.code;
        remember(item, part, typeof code === 'string' ? code : 'unknown', error instanceof Error ? error.message : String(error));
      },
      aside: () => [...own.aside.values()].filter(a => a.tryAgainAt <= this.now()).map(a => ({ ...a })),
    };
  }

  private of(source: CollectorSource): MemorySource {
    const own = this.accounts.get(accountKey(source.account));
    if (!own || own.source.id !== source.id) throw new Error(`The source ${source.id} is gone.`);
    return own;
  }

  /** What the brain holds for a source, sorted by its name. */
  pages(source: CollectorSource): MemoryPage[] { return [...this.of(source).pages.values()].sort((a, b) => a.slug < b.slug ? -1 : 1).map(p => ({ ...p })); }
  /** Every save of this item is refused from now on; null lets it through again. */
  refuse(item: string, refusal: { code: string; message: string } | null): void { if (refusal) this.refusals.set(item, refusal); else this.refusals.delete(item); }
  /** The owner removes the page for good. */
  removeForGood(source: CollectorSource, item: string): void { this.of(source).pages.delete(item); this.of(source).removed.add(item); }
  /** The owner shares the source, or takes that back. */
  share(source: CollectorSource, shared = true): void { this.of(source).source.ownerOnly = !shared; }
  removeSource(source: CollectorSource): void { this.accounts.delete(accountKey(source.account)); }
  /** The running collector loses its lock, as when its computer slept. */
  loseLock(source: CollectorSource): void {
    const lock = this.running.get(accountKey(source.account));
    this.running.delete(accountKey(source.account));
    lock?.abort(new CollectorStoppedError({ reason: 'lock_lost', message: 'Another run took over this account.' }));
  }
  /** Saves are only accepted from now on, as on a brain whose files GBrain owns, until `settle`. */
  holdSaves(): void { this.waiting ??= []; }
  settle(): void { const waiting = this.waiting ?? []; this.waiting = null; for (const put of waiting) put(); }
  /** A copy of everything, and putting an older one back. */
  backup(): unknown { return structuredClone(this.accounts); }
  restore(backup: unknown): void { this.accounts = structuredClone(backup) as Map<string, MemorySource>; }
}
