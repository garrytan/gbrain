/**
 * Where a collector puts what it read. A collector lists changes at a service and makes pages; it knows no database.
 * Each engine has one `CollectorStore`, and `saving-memory.ts` is one in memory for tests.
 *
 *   const source = await store.openSource({ account: { service: 'x', id: '123' }, ownerOnly: true });
 *   const result = await store.withAccount(source, async run => {
 *     for (const item of run.aside()) await run.savePage(await pageOf(item.item));
 *     for await (const batch of changesSince(run.position<MyPosition>())) {
 *       for (const page of batch.pages) await run.savePage(page);
 *       await run.keep(batch.position);
 *     }
 *   });
 *
 * After a crash or a restart the next run gets the position kept last, reads from there, and saves the same pages
 * again, which changes nothing. So: save the pages of a stretch first, then keep the position behind it.
 *
 * An item that can't be saved never stops a run. It is set aside, `aside()` offers it again in later runs, and the
 * position may move past it.
 *
 * Every time here is in epoch milliseconds.
 *
 * Nothing is deleted because something is missing: `deletePage` is the only way, and it wants the service's word.
 */

import { ConnectorAccessDeniedError, ConnectorAuthError, ConnectorRateLimitedError, ConnectorRunLimitError } from './client.ts';

/** One account at one service. `id` is the service's own ID that never changes, not an address or a name. */
export interface CollectorAccount {
  service: string;
  id: string;
  /** For the owner to recognise it. */
  label?: string;
}

export type CollectorSettings = Record<string, string | number | boolean | null | readonly string[]>;

export interface CollectorSourceSpec {
  account: CollectorAccount;
  /** True: only the brain's owner reads the source, from its first page on. Always true for messages. */
  ownerOnly: boolean;
  /** The ID of a new source. Default: the service, with a random ending when that one is taken. */
  sourceId?: string;
  name?: string;
  /** What the owner chose, for a new source: a time zone, what to leave out, the name of the saved sign-in. Never a key. */
  settings?: CollectorSettings;
}

export interface CollectorSource {
  id: string;
  account: CollectorAccount;
  /** As it is now: false once the owner shared it. */
  ownerOnly: boolean;
  settings: CollectorSettings;
}

export interface CollectorPage {
  /** The service's ID of what the page shows, unique in the source: a post, `<chat>/<day>`. The page is found again by it, wherever it was moved to. */
  item: string;
  /** Where a new page goes, ending in `.md`. A page that is there already stays where it is. */
  path: string;
  /** The whole page with its frontmatter. Outside text in it went through `neutralizeOutsideText`. The store writes `collector_item` and `collector_part` into the header. */
  markdown: string;
  /** True: the page carries the private mark. */
  private: boolean;
  /** The repository, calendar or chat it belongs to, when the service is read in parts. */
  part?: string;
  /** Other IDs or the link of the same thing, so that a page an earlier collector wrote is recognised. */
  sameAs?: readonly string[];
}

/** Text to add to a page, for services that hand a message over only once. */
export interface CollectorAddition extends Omit<CollectorPage, 'markdown'> {
  /** The start of the page, used when there is none yet. */
  head: string;
  /** Outside text in it went through `neutralizeOutsideText`. */
  text: string;
  /** Written down by the collector before the first attempt. The same ID adds the text once, however often it is sent. */
  requestId: string;
}

export type PageSaved =
  | { status: 'saved'; slug: string }
  /** It was there already, word for word. */
  | { status: 'unchanged'; slug: string }
  /** Accepted and safe, and in the brain shortly. A position kept after it waits for it. */
  | { status: 'pending'; slug: string }
  /** An earlier collector has a page for this. Nothing was written. */
  | { status: 'exists'; slug: string }
  /** The owner removed it for good. Nothing was written, and nothing will be. */
  | { status: 'removed_by_owner' }
  /** Nothing was written. The item is set aside. */
  | { status: 'refused'; code: string; message: string };

/**
 * What became of text for a page. `deleted`: the item's page was deleted and can still be restored, with everything in it.
 * Nothing was written; the text goes onto a page of its own, for another item. Text that is refused isn't set aside,
 * because the collector still has it: `aside` can't ask the service for it again.
 */
export type TextAdded = PageSaved | { status: 'deleted'; slug: string };

/** `service_deleted`: the service says this item is deleted. `read_empty`: a complete, successful read of exactly this item (a day of a chat) came back empty. */
export type DeletionProof = 'service_deleted' | 'read_empty';

export type PageDeleted =
  | { status: 'deleted' | 'pending'; slug: string }
  | { status: 'absent' }
  | { status: 'refused'; code: string; message: string };

/** What became of an addition: `none`, nothing arrived under its ID; `ended`, it was turned down and may be sent under a new ID. */
export type AdditionOutcome = 'none' | 'pending' | 'committed' | 'ended';

export interface SavedItem { item: string; slug: string; part?: string }

export interface AsideItem {
  item: string;
  part?: string;
  code: string;
  message: string;
  since: number;
  tryAgainAt: number;
  failures: number;
}

export type CollectorStopReason =
  /** Another run holds this account. */
  | 'busy'
  | 'signed_out' | 'permission_missing' | 'rate_limited' | 'run_limit' | 'cancelled' | 'failing'
  /** The account's lock went to somebody else. Nothing more was written. */
  | 'lock_lost';

/** Why a run ended early. What it kept stays, and the next run goes on from there. */
export interface CollectorStop {
  reason: CollectorStopReason;
  message: string;
  retryAt?: number;
}

/** What a collector says at the end of its run. Nothing: it is through. */
export interface CollectorEnd {
  stopped?: CollectorStop | null;
  /** There is older history still to read. */
  more?: boolean;
  /** The same, for a collector whose `more` also stands for what was set aside. */
  olderLeft?: boolean;
  /** Everything new is saved, and a run that ended early only left older history. */
  upToDate?: boolean;
  /** When the newest thing it knows of was written, in epoch ms. */
  newestAt?: number | null;
}

export interface CollectorRunResult {
  sourceId: string;
  startedAt: number;
  finishedAt: number;
  saved: number;
  unchanged: number;
  deleted: number;
  /** Accepted, and not in the brain yet when the run ended. */
  pending: number;
  refused: number;
  /** Everything set aside by now, earlier runs included. */
  aside: number;
  more: boolean;
  olderLeft?: boolean;
  upToDate?: boolean;
  newestAt?: number;
  stopped: CollectorStop | null;
}

export type OlderItems = 'loading' | 'done';

export interface CollectorStatus {
  /** The end of the last good run (`isGoodRun`). */
  lastGoodAt: number | null;
  lastRun: CollectorRunResult | null;
  /** Whether older history is still being read. Null: no run has said. */
  olderItems?: OlderItems | null;
  /** When the newest thing in it was written, as far as the runs said. */
  newestAt?: number | null;
}

/** Whether a run brought everything new. One that only ran out of time or requests in older history did. */
export const isGoodRun = ({ stopped, upToDate }: Pick<CollectorRunResult, 'stopped' | 'upToDate'>): boolean =>
  !stopped || (upToDate === true && ['rate_limited', 'run_limit', 'cancelled'].includes(stopped.reason));

/** What a collector said at the end, for the result of its run. */
export const endOf = (end: CollectorEnd | void): Pick<CollectorRunResult, 'more' | 'olderLeft' | 'upToDate' | 'newestAt'> =>
  ({ more: end?.more ?? false, ...(end?.olderLeft === undefined ? {} : { olderLeft: end.olderLeft }), ...(end?.upToDate ? { upToDate: true } : {}), ...(end?.newestAt && end.newestAt > 0 && Number.isFinite(end.newestAt) ? { newestAt: Math.floor(end.newestAt) } : {}) });

export const newestAfter = ({ newestAt = 0 }: Pick<CollectorRunResult, 'newestAt'>, before: number | null = null): number | null => Math.max(newestAt, before ?? 0) || null;

/** After a run. One that ended before it could tell leaves what was known. */
export const olderItemsAfter = (run: Pick<CollectorRunResult, 'stopped' | 'upToDate' | 'more' | 'olderLeft'>, before: OlderItems | null = null): OlderItems | null =>
  run.olderLeft ?? run.more ? (isGoodRun(run) ? 'loading' : before ?? 'loading') : isGoodRun(run) ? 'done' : before;

export interface CollectorRun {
  readonly source: CollectorSource;
  /** Aborted when the run is cancelled or the lock is lost. Pass it to every request. */
  readonly signal: AbortSignal;
  /** The position kept last, in this run too, for the whole account or one part. Null: never, or the source was removed. */
  position<P>(part?: string): P | null;
  /**
   * Keeps a position, as JSON. The next run gets it only once every page accepted before it is in the brain. Null forgets
   * it. Positions are written out every few seconds and at the end of the run. Once the run is cancelled or out of time no
   * page is saved any more, but this still works, so that the next run goes on behind what this one did.
   */
  keep(position: unknown, part?: string): Promise<void>;
  savePage(page: CollectorPage): Promise<PageSaved>;
  /**
   * The page of an item as this collector made it, or null: to add to what the service no longer has. Waits for a save of
   * it that is pending. What the owner wrote on the page isn't in it, and `savePage` keeps that. It has the header lines
   * the store writes; `savePage` takes it back with those.
   */
  page(item: string): Promise<string | null>;
  /**
   * Adds text at the end of an item's page, and makes the page when there is none. It answers once the text is in, so a
   * message may be acknowledged after `saved` or `unchanged`. An item is written by `savePage` or by `addText`, not by
   * both, and one page stays under about 1 MB: go on in a second one.
   */
  addText(addition: CollectorAddition): Promise<TextAdded>;
  outcome(requestId: string): Promise<AdditionOutcome>;
  deletePage(item: string, proof: DeletionProof): Promise<PageDeleted>;
  /** The items that have a page here, to compare with a complete list. One that is missing there has to be asked for by itself. */
  items(part?: string): AsyncIterable<SavedItem>;
  /** Remembers an item that couldn't be read. Saving or deleting it later takes it off again. */
  setAside(item: { item: string; part?: string }, error: unknown): Promise<void>;
  /** The items set aside whose time to be tried again has come. */
  aside(): readonly AsideItem[];
}

export interface CollectorStore {
  readonly engine: 'pglite' | 'postgres' | 'rust-next' | 'memory';
  /** Finds the account's source or makes it. One account has one source: another `sourceId` for it is refused with `CollectorAccountTakenError`. */
  openSource(spec: CollectorSourceSpec): Promise<CollectorSource>;
  sources(service?: string): Promise<CollectorSource[]>;
  /** Replaces the settings. Pages and positions stay as they are; a collector that needs to begin anew forgets its position itself. */
  configure(source: CollectorSource, settings: CollectorSettings): Promise<CollectorSource>;
  /**
   * Runs `work` as the only one reading this account, whichever process the others are in. When another run holds it,
   * `work` isn't called and the result is `stopped: { reason: 'busy' }`. An error thrown in `work` that says the account
   * can't be read now becomes `stopped`; any other is recorded as `failing` and thrown on.
   */
  withAccount(source: CollectorSource, work: (run: CollectorRun) => Promise<CollectorEnd | void>, opts?: { signal?: AbortSignal }): Promise<CollectorRunResult>;
  status(source: CollectorSource): Promise<CollectorStatus>;
}

export class CollectorAccountTakenError extends Error {
  readonly code = 'collector_account_taken';
  constructor(readonly sourceId: string, service: string) {
    super(`The source ${sourceId} already collects this ${service} account.`);
    this.name = 'CollectorAccountTakenError';
  }
}

/** Thrown by a run's calls once it is cancelled or its lock is lost. */
export class CollectorStoppedError extends Error {
  constructor(readonly stop: CollectorStop) {
    super(stop.message);
    this.name = 'CollectorStoppedError';
  }
}

/** At so many items set aside the trouble isn't theirs: the run stops as `failing`, and the position stays. */
export const ASIDE_LIMIT = 1000;
const HOUR_MS = 3_600_000;
const AGAIN_AFTER_MS: readonly number[] = [HOUR_MS, 6 * HOUR_MS, 24 * HOUR_MS];
const WEEK_OF_FAILURES = 9;

/** When an item that failed so often is tried again: after 1, 6 and 24 hours, then daily for a week, then weekly. */
export const asideUntil = (failures: number, now: number): number =>
  now + (failures > WEEK_OF_FAILURES ? 7 * 24 * HOUR_MS : AGAIN_AFTER_MS[Math.min(failures, AGAIN_AFTER_MS.length) - 1]!);

/** Sets an item aside once more in `aside`. At `ASIDE_LIMIT` it stops the run. */
export function putAside<A extends AsideItem>(aside: Map<string, A>, { item, part }: { item: string; part?: string }, code: string, message: string, now: number): A {
  const before = aside.get(item);
  if (!before && aside.size >= ASIDE_LIMIT) throw new CollectorStoppedError({ reason: 'failing', message: `${ASIDE_LIMIT} items couldn't be saved. The last one: ${message}` });
  const failures = (before?.failures ?? 0) + 1;
  const put = { item, ...(part === undefined ? {} : { part }), code, message: message.slice(0, 500), since: before?.since ?? now, failures, tryAgainAt: asideUntil(failures, now) } as A;
  aside.set(item, put);
  return put;
}

/** Why an error ends the run, or null when it's about one item or is a fault in the code. */
export function collectorStopOf(error: unknown, signal?: AbortSignal): CollectorStop | null {
  if (error instanceof CollectorStoppedError) return error.stop;
  const message = error instanceof Error ? error.message : String(error);
  const name = (thrown: unknown) => (thrown as { name?: string } | null)?.name;
  if (name(error) === 'LockStolenError' || (signal?.aborted && name(signal.reason) === 'LockStolenError')) return { reason: 'lock_lost', message: 'Another run took over this account.' };
  if (name(error) === 'ConnectorWaitBudgetStop') return { reason: 'run_limit', message };
  if (signal?.aborted) {
    if (signal.reason instanceof CollectorStoppedError) return signal.reason.stop;
    return name(signal.reason) === 'TimeoutError' ? { reason: 'run_limit', message: 'The time for this run is over.' } : { reason: 'cancelled', message: 'The run was cancelled.' };
  }
  if (error instanceof ConnectorAuthError) return { reason: 'signed_out', message };
  if (error instanceof ConnectorAccessDeniedError) return { reason: 'permission_missing', message };
  if (error instanceof ConnectorRateLimitedError) return { reason: 'rate_limited', message, ...(error.retryAt ? { retryAt: error.retryAt } : {}) };
  if (error instanceof ConnectorRunLimitError) return { reason: 'run_limit', message };
  return null;
}

const sound = (id: string) => /^[^\p{Cc}]{1,500}$/u.test(id) && id.isWellFormed();

/** What is wrong with a page before any engine sees it, or null. */
export function pageProblem(page: Pick<CollectorPage, 'item' | 'path' | 'part'>): { code: string; message: string } | null {
  if (!sound(page.item) || (page.part !== undefined && !sound(page.part))) return { code: 'invalid_item', message: 'The ID of the item or its part is empty, too long or has control characters.' };
  const names = page.path.split('/');
  if (!page.path.endsWith('.md') || page.path.includes('\\') || !sound(page.path) || names.some(name => !name || name === '.' || name === '..' || name === '.md'))
    return { code: 'invalid_path', message: 'The path of a page is relative, without `..`, and ends in `.md`.' };
  return null;
}

/** One service's collector. It is listed in `collectors.ts`, and `gbrain sync` and autopilot run it on every engine. */
export interface Collector {
  service: string;
  /** Reads what is new and hands it to `run`. What the owner chose is in `run.source.settings`. */
  collect(run: CollectorRun): Promise<CollectorEnd | void>;
  /** How an owner adds a source with `gbrain sources add <id> --kind <service>`. */
  setup?: {
    /** The names of its flags, without the dashes. */
    flags: readonly string[];
    /** Asks the service whose account it is and checks the key. What it throws is shown to the owner, and nothing is made. */
    spec(flags: Readonly<Record<string, string>>): Promise<CollectorSourceSpec>;
    /** Throws when a source that has pages can't go over to these settings. Nothing is changed then. One without a page takes them all, so a position from before must not hold on to others. */
    checkChange?(now: CollectorSettings, wanted: CollectorSettings): void;
  };
}
