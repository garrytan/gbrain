/**
 * The `CollectorStore` of a brain on PGLite or Postgres. Pages take the way every connector's pages take
 * (`publishConnectorPage`, and the write journal on a managed brain), and are found again by `collector_item` in their
 * header. What a source keeps is in `op_checkpoints`: its positions in the connector cursor, so that on a managed brain
 * none passes a page that isn't in yet, and the items set aside with the last run in a row of their own.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { SyncOpts } from '../../commands/sync.ts';
import { isOwnerOnlySourceConfig } from '../access/owner-only.ts';
import { sanitizeForJsonb } from '../batch-rows.ts';
import { loadConfig } from '../config.ts';
import { fenceLockRow, LockStolenError, LockUnavailableError, withRefreshingLock, type DbLockHandle } from '../db-lock.ts';
import type { BrainEngine } from '../engine.ts';
import { retireFactsFromPage } from '../facts/retire.ts';
import { hasSomebodysText, markRendered, pageAsRendered } from '../google/own-text.ts';
import { serializePageToMarkdown } from '../markdown.ts';
import { connectorIdentity } from '../persistence/connector-identity.ts';
import { connectorStateKey } from '../persistence/connector-state.ts';
import { connectorWaitBudget, ConnectorWaitBudgetStop, withConnectorSync, type ManagedConnectorSync } from '../persistence/connector-sync.ts';
import { getWriteRequest, getWriteRequestById } from '../persistence/journal.ts';
import { TERMINAL_STATES } from '../persistence/model.ts';
import { admitPageAppend } from '../persistence/page-append.ts';
import { initializeLocalPersistence, requestPrincipalForContext } from '../persistence/page-mutations.ts';
import { isTerminalWriteState, isWriteRequestId } from '../persistence/types.ts';
import { OperationError, type OperationContext } from '../ops/contract.ts';
import { isRetryableConnError } from '../retry-matcher.ts';
import type { Page } from '../types.ts';
import { addSource } from '../sources-ops.ts';
import { slugifyPath } from '../sync.ts';
import {
  afterConnectorPublish, afterStoppedConnectorRun, connectorOwedFacts, deleteConnectorPage, isReadAlready, publishConnectorPage, recordRateLimit,
  type ConnectorPublishCtx, type PublishSummary,
} from './api-source.ts';
import { ConnectorAccessDeniedError, ConnectorAuthError } from './client.ts';
import { COLLECTOR_KIND, parseCollectorSourceConfig } from './collector-config.ts';
import { pageWithoutMarks, withItem, withoutMarks } from './collector-page.ts';
import { assertConnectorIdentity } from './connector-text.ts';
import { connectorDbCursorKey, readConnectorDbCursor, writeConnectorDbCursor } from './db-cursor.ts';
import { classifyConnectorError } from './item-holds.ts';
import { writeHeldRetryPointer } from './item-holds-store.ts';
import { storedConnectorPage } from './fence-carry.ts';
import { itemBeforeSql, type NamingPage, pagesNamingItem } from './owner-labels.ts';
import { purgedPageOfItem } from './purged-item.ts';
import {
  CollectorAccountTakenError, collectorStopOf, CollectorStoppedError, isGoodRun, olderItemsAfter, pageProblem, putAside,
  type AdditionOutcome, type AsideItem, type CollectorAccount, type CollectorAddition, type CollectorEnd, type CollectorPage, type CollectorRun, type CollectorRunResult, type CollectorSettings, type CollectorSource,
  type CollectorSourceSpec, type CollectorStatus, type CollectorStop, type CollectorStore, type DeletionProof, type OlderItems, type PageDeleted, type PageSaved, type SavedItem, type TextAdded,
} from './saving.ts';

export const COLLECTOR_STATE_OP = 'collector-state';
/** Positions are written out this often during a run, and at its end. */
const WRITE_OUT_MS = 10_000;
const OPEN_WAIT_MS = 10_000;
const SILENT = { info() {}, warn() {}, error() {} };
const LOST: CollectorStop = { reason: 'lock_lost', message: 'Another run took over this account.' };

type RunOptions = Omit<SyncOpts, 'signal' | 'sourceId'>;
type Work = (run: CollectorRun) => Promise<CollectorEnd | void>;
type ItemPage = Pick<NamingPage, 'slug' | 'source_path' | 'live'> & { headless?: true };
interface SourceRow { id: string; incarnation: string; archived: boolean; config: Record<string, unknown> }
interface Aside extends AsideItem { /** The write that failed on a managed brain. */ requestId?: string }
export interface State { version: 1; source_id: string; incarnation: string; aside: Aside[]; last_run: CollectorRunResult | null; last_good_at: number | null; older_items?: OlderItems | null }
interface OpenWrite { slug: string; writeId?: string; part?: string }
interface Positions extends Record<string, unknown> { /** By part, each as JSON text. */ positions: Record<string, string> }

export interface CollectorRunOutcome {
  result: CollectorRunResult;
  summary: PublishSummary;
  /** What made the run end, when that is an error of the source. */
  failure?: unknown;
  /** The failure is no stop a collector knows: it is thrown on. */
  fault: boolean;
  /** Accepted writes of a managed brain were still open, so the position waits for them. */
  deferred: boolean;
}

export const collectorLockId = ({ service, id }: CollectorAccount) => `collector:${service}:${createHash('sha256').update(id).digest('hex').slice(0, 32)}`;

const ROW_SQL = `SELECT id, incarnation::text AS incarnation, archived, config FROM sources WHERE config->>'kind' = '${COLLECTOR_KIND}'`;

const sourceOf = ({ id, config }: SourceRow): CollectorSource => {
  const { service, accountId } = parseCollectorSourceConfig(config);
  return { id, account: { service, id: accountId, ...(typeof config.account_label === 'string' ? { label: config.account_label } : {}) },
    ownerOnly: isOwnerOnlySourceConfig(config), settings: (config.settings ?? {}) as CollectorSettings };
};

export class BrainCollectorStore implements CollectorStore {
  constructor(private readonly brain: BrainEngine, private readonly options: RunOptions = {}) {}

  get engine(): 'pglite' | 'postgres' { return this.brain.kind; }

  async openSource(spec: CollectorSourceSpec): Promise<CollectorSource> {
    const { account } = spec;
    if (!/^[a-z][a-z0-9-]{0,22}$/.test(account.service)) throw new Error('The name of a service is up to 23 lower-case letters, digits and hyphens.');
    if (pageProblem({ item: account.id, path: 'a.md' })) throw new Error(`The ID of this ${account.service} account is empty, too long or has control characters.`);
    const known = await this.known(spec);
    if (known) return known;
    for (const until = Date.now() + OPEN_WAIT_MS; ;) {
      try {
        return await withRefreshingLock(this.brain, `collector-open:${account.service}`, async () => await this.known(spec) ?? await this.add(spec));
      } catch (error) {
        if (!(error instanceof LockUnavailableError) || Date.now() > until) throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  }

  private async known({ account, sourceId }: CollectorSourceSpec): Promise<CollectorSource | null> {
    const [row] = await this.brain.executeRaw<SourceRow>(`${ROW_SQL} AND config->>'service' = $1 AND config->>'account_id' = $2 ORDER BY archived, id LIMIT 1`, [account.service, account.id]);
    if (!row) return null;
    if (sourceId && sourceId !== row.id) throw new CollectorAccountTakenError(row.id, account.service);
    if (row.archived) throw new OperationError('invalid_params', `The source ${row.id} collects this ${account.service} account and is archived.`, `To collect again: gbrain sources restore ${row.id}`);
    return sourceOf(row);
  }

  private async add(spec: CollectorSourceSpec): Promise<CollectorSource> {
    const { service } = spec.account;
    const taken = !spec.sourceId && (await this.brain.executeRaw('SELECT 1 FROM sources WHERE id = $1', [service])).length > 0;
    const id = spec.sourceId ?? (taken ? `${service}-${randomUUID().slice(0, 8)}` : service);
    await addSource(this.brain, { id, ...(spec.name ? { name: spec.name } : {}), federated: true, collector: { account: spec.account, ownerOnly: spec.ownerOnly, settings: spec.settings ?? {} } });
    return sourceOf(await this.row(id));
  }

  private async row(id: string): Promise<SourceRow> {
    const [row] = await this.brain.executeRaw<SourceRow>(`${ROW_SQL} AND id = $1`, [id]);
    if (!row || row.archived) throw new Error(`The source ${id} is ${row ? 'archived' : 'gone'}.`);
    return row;
  }

  async sources(service?: string): Promise<CollectorSource[]> {
    return (await this.brain.executeRaw<SourceRow>(`${ROW_SQL} AND NOT archived AND ($1::text IS NULL OR config->>'service' = $1) ORDER BY id`, [service ?? null])).map(sourceOf);
  }

  async configure({ id }: CollectorSource, settings: CollectorSettings): Promise<CollectorSource> {
    await this.row(id);
    await this.brain.updateSourceConfig(id, { settings });
    return sourceOf(await this.row(id));
  }

  async status({ id }: CollectorSource): Promise<CollectorStatus> {
    const state = await readState(this.brain, await this.row(id));
    return { lastGoodAt: state.last_good_at, lastRun: state.last_run, olderItems: state.older_items ?? null };
  }

  async withAccount(source: CollectorSource, work: Work, opts: { signal?: AbortSignal } = {}): Promise<CollectorRunResult> {
    const { result, fault, failure } = await this.run(source.id, work, opts.signal);
    if (fault) throw failure;
    return result;
  }

  /** `withAccount`, and what `gbrain sync` reports of it. */
  async run(id: string, work: Work, cancel?: AbortSignal): Promise<CollectorRunOutcome> {
    const row = await this.row(id);
    const source = sourceOf(row);
    const now = Date.now();
    const outcome: CollectorRunOutcome = { fault: false, deferred: false,
      result: { sourceId: id, startedAt: now, finishedAt: now, saved: 0, unchanged: 0, deleted: 0, pending: 0, refused: 0, aside: 0, more: false, stopped: null },
      summary: { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 } };
    try {
      await withRefreshingLock(this.brain, collectorLockId(source.account), (held, lock) =>
        // `cancel` stays out of the managed session, which writes nothing once its signal is aborted, not even a position.
        withConnectorSync<void>(this.brain, id, COLLECTOR_KIND, parseCollectorSourceConfig(row.config), this.options, async (managed, options) => {
          const signals = [held, cancel, options.signal].filter((signal): signal is AbortSignal => !!signal);
          await new BrainRun(this.brain, row, source, lock, managed, this.options, signals, outcome).go(work);
          if (outcome.failure !== undefined) throw outcome.failure;
          if (outcome.result.stopped?.reason === 'lock_lost') throw new LockStolenError(lock.id);
        }, () => { outcome.deferred = true; }));
    } catch (error) {
      if (error instanceof LockUnavailableError) outcome.result.stopped = { reason: 'busy', message: `Another run is reading this ${source.account.service} account.` };
      else if (error instanceof LockStolenError) outcome.result.stopped = LOST;
      else if (outcome.failure === undefined || error !== outcome.failure) throw error;
    }
    return outcome;
  }
}

export async function readState(engine: Pick<BrainEngine, 'executeRaw'>, { id, incarnation }: Pick<SourceRow, 'id' | 'incarnation'>): Promise<State> {
  const [row] = await engine.executeRaw<{ completed_keys: State[] }>('SELECT completed_keys FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [COLLECTOR_STATE_OP, connectorStateKey(id, incarnation)]);
  return row?.completed_keys?.[0] ?? { version: 1, source_id: id, incarnation, aside: [], last_run: null, last_good_at: null };
}

/** For `gbrain sources status`. */
export async function collectorStateView(engine: Pick<BrainEngine, 'executeRaw'>, source: Pick<SourceRow, 'id' | 'incarnation'>) {
  const { last_run, aside } = await readState(engine, source);
  return { last_run, missing: aside.map(({ item, code, message }) => ({ item, code, message })) };
}

export const writeState = (tx: Pick<BrainEngine, 'executeRaw'>, state: State) => tx.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)
  ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()`, [COLLECTOR_STATE_OP, connectorStateKey(state.source_id, state.incarnation), JSON.stringify([state])]);

/** The pages that were saved without their header, as an agent may do, and the item each was made for, the live ones first. Their versions tell, unless some of them are gone. `slugs`: only these. */
export const collectorPagesWithoutHeader = (engine: BrainEngine, sourceId: string, slugs?: string[]) => engine.executeRaw<{ slug: string; source_path: string | null; item: string; live: boolean; frontmatter?: undefined }>(`SELECT p.slug, p.source_path, made_for.item, p.deleted_at IS NULL AS live FROM pages p,
  LATERAL (${itemBeforeSql('collector_item', 'p.id', 'sure')}) made_for
  WHERE p.source_id=$1 AND p.version_history_gap_at IS NULL AND p.frontmatter->>'collector_item' IS NULL AND ($2::text[] IS NULL OR p.slug = ANY($2::text[])) ORDER BY live DESC, p.id`, [sourceId, slugs ?? null]);

/** The path a page was saved with, whose letters can be larger than its slug's. */
const pathOf = ({ slug, source_path }: { slug: string; source_path: string | null }) => source_path && slugifyPath(source_path) === slug ? source_path : `${slug}.md`;

/** A page of which the service has nothing any more: its title and day. What somebody wrote on it is put back when it is saved. */
const withoutItsItem = (page: Page, service: string): Page => ({ ...page, frontmatter: page.frontmatter.date === undefined ? {} : { date: page.frontmatter.date },
  compiled_truth: `# ${page.title}\n\nThis was deleted at ${service}, or is on another page now. What was added to this page stays.`, timeline: '' });

/** One run over one account, whose lock is held. */
class BrainRun {
  private readonly lost = new AbortController();
  private readonly signal: AbortSignal;
  private readonly cursorKey: string;
  private readonly ctx: ConnectorPublishCtx;
  private state!: State;
  private readonly aside = new Map<string, Aside>();
  private positions = new Map<string, string>();
  private changed = false;
  private writtenOut = Date.now();
  /** The last write of an item, accepted and not seen to land. Without `writeId` it is a deletion. */
  private readonly open = new Map<string, OpenWrite>();
  /** One call at a time, whatever a collector sends at once. */
  private last: Promise<unknown> = Promise.resolve();
  private over = false;
  /** The pages without a header by item, as at the first question for an item without a page. Each is looked at again before it counts. */
  private headless: Map<string, string[]> | undefined;

  constructor(private readonly engine: BrainEngine, private readonly row: SourceRow, private readonly source: CollectorSource, private readonly lock: DbLockHandle,
    private readonly managed: ManagedConnectorSync | null, private readonly options: RunOptions, signals: AbortSignal[], private readonly outcome: CollectorRunOutcome) {
    this.signal = AbortSignal.any([...signals, this.lost.signal]);
    this.cursorKey = connectorDbCursorKey(row.id, row.incarnation, connectorIdentity(COLLECTOR_KIND, row.config, null));
    this.ctx = { engine, sourceId: row.id, managed, summary: outcome.summary, label: source.account.service, tag: COLLECTOR_KIND, record: 'database', dir: null, gated: true, fence: tx => this.fence(tx) };
  }

  async go(work: Work): Promise<void> {
    const { outcome, managed } = this;
    const { result } = outcome;
    await managed?.assertAccount({ kind: COLLECTOR_KIND, service: this.source.account.service, id: this.source.account.id });
    this.state = await readState(this.engine, this.row);
    for (const item of this.state.aside) this.aside.set(item.item, item);
    const kept = managed ? managed.state<Positions>({ positions: {} }) : (await readConnectorDbCursor(this.engine, this.cursorKey)).state as Positions | null;
    if (!this.options.full) this.positions = new Map(Object.entries(kept?.positions ?? {}));
    this.ctx.owed = await connectorOwedFacts(this.engine, this.row.id, managed, this.options);
    let error: unknown;
    try {
      const end = await work(this.face());
      await this.last.catch(() => undefined);
      result.more = end?.more ?? false;
      if (end?.upToDate) result.upToDate = true;
      result.stopped = end?.stopped ?? null;
    } catch (thrown) {
      await this.last.catch(() => undefined);
      error = thrown;
      const stop = collectorStopOf(thrown, this.signal);
      outcome.fault = !stop;
      result.stopped = stop ?? { reason: 'failing', message: thrown instanceof Error ? thrown.message : String(thrown) };
    }
    this.over = true;
    if (this.signal.aborted && !outcome.fault) result.stopped = this.accountLost() ? LOST : result.stopped ?? collectorStopOf(null, this.signal);
    const stop = result.stopped;
    if (stop?.reason === 'lock_lost') return;
    if (stop && ['signed_out', 'permission_missing', 'failing'].includes(stop.reason)) {
      outcome.failure = error ?? (stop.reason === 'signed_out' ? new ConnectorAuthError(stop.message) : stop.reason === 'permission_missing' ? new ConnectorAccessDeniedError(stop.message) : new Error(stop.message));
    }
    try { await this.end(); } catch (failed) {
      if (collectorStopOf(failed)?.reason === 'lock_lost') { Object.assign(outcome, { failure: undefined, fault: false }); result.stopped = LOST; return; }
      if (!stop) throw failed;
      process.stderr.write(`[collector] ${this.row.id}: the run stopped (${stop.message}), and what it kept last couldn't be written: ${failed instanceof Error ? failed.message : String(failed)}\n`);
    }
  }

  private async end(): Promise<void> {
    const { result } = this.outcome;
    await this.managed?.drainPending();
    for (const [item, write] of this.open) {
      const became = this.became(write);
      if (became === 'pending') result.pending++;
      else if (became !== 'failed') this.forget(item);
      else this.refuse({ item, part: write.part }, 'write_failed', 'The brain accepted the page and then could not write it.', write.slug, (await getWriteRequestById(this.engine, write.writeId!))?.request_id);
    }
    result.finishedAt = Date.now();
    result.aside = this.aside.size;
    this.state.last_run = { ...result, stopped: result.stopped && { ...result.stopped, message: sanitizeForJsonb(result.stopped.message.slice(0, 500)) } };
    const isGood = isGoodRun(result);
    if (isGood) this.state.last_good_at = result.finishedAt;
    this.state.older_items = olderItemsAfter(result, this.state.older_items);
    await this.writeOut(isGood);
    if (result.stopped?.reason === 'rate_limited' && result.stopped.retryAt) await recordRateLimit(this.engine, this.row.id, result.stopped.retryAt);
    await (result.stopped ? afterStoppedConnectorRun : afterConnectorPublish)(this.ctx, this.options);
  }

  /** What is set aside first: a position may have passed those items. */
  private async writeOut(good = false): Promise<void> {
    const { id, incarnation } = this.row;
    this.state.aside = [...this.aside.values()];
    const positions: Positions = { positions: Object.fromEntries(this.positions) };
    await this.engine.transaction(async tx => {
      await this.fence(tx);
      await writeState(tx, this.state);
      if (this.managed) return;
      await writeConnectorDbCursor(tx, this.cursorKey, positions);
      if (good) await tx.executeRaw('UPDATE sources SET last_sync_at=now() WHERE id=$1 AND incarnation=$2::uuid', [id, incarnation]);
    });
    await this.managed?.saveState(positions, good);
    this.changed = false;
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
        assertConnectorIdentity({ part });
        const text = JSON.stringify(position ?? null);
        if (text === (positions.get(part) ?? 'null')) return;
        if (text === 'null') positions.delete(part); else positions.set(part, text);
        this.changed = true;
        if (Date.now() - this.writtenOut >= WRITE_OUT_MS) await this.writeOut();
      }),
      savePage: page => queued(() => this.savePage(page)),
      page: (item, asItStands) => queued(() => this.page(item, asItStands)),
      addText: addition => queued(() => this.addText(addition)),
      outcome: requestId => queued(() => this.outcomeOf(requestId)),
      deletePage: (item, proof) => queued(() => this.takeAway(item, proof)),
      items: part => this.items(part),
      setAside: (item, error) => queued(async () => {
        await this.check();
        const stop = collectorStopOf(error, this.signal);
        if (stop) throw new CollectorStoppedError(stop);
        await this.supersede(item.item);
        const { code, message } = classifyConnectorError(error);
        const own = (error as { code?: unknown } | null)?.code;
        this.putAside(item, typeof own === 'string' ? own : code, message);
      }),
      aside: () => [...aside.values()].filter(({ item, tryAgainAt }) => tryAgainAt <= Date.now() && !this.open.has(item)).map(({ requestId: _, ...item }) => item),
    };
  }

  private accountLost(): boolean { return this.signal.aborted && collectorStopOf(null, this.signal)!.reason === 'lock_lost'; }

  /** In the transaction of a write: nothing is written once the account went to another run. */
  private async fence(tx: Pick<BrainEngine, 'executeRaw'>): Promise<void> {
    if (!(await fenceLockRow(tx, this.lock.id, this.lock.acquisitionToken)).length) throw new LockStolenError(this.lock.id);
  }

  /** Before every write: the run goes on, and the account is still its own. */
  private async check(): Promise<void> {
    if (!this.signal.aborted && !(await fenceLockRow(this.engine, this.lock.id, this.lock.acquisitionToken)).length) this.lost.abort(new CollectorStoppedError(LOST));
    if (this.signal.aborted) throw new CollectorStoppedError(collectorStopOf(null, this.signal)!);
  }

  private putAside({ item, part }: { item: string; part?: string }, code: string, message: string): Aside {
    const clean = (text: string) => sanitizeForJsonb(text.slice(0, 500));
    return putAside(this.aside, { item: clean(item), ...(part === undefined ? {} : { part: clean(part) }) }, clean(code), clean(message), Date.now());
  }

  private refuse(item: { item: string; part?: string; isText?: true }, code: string, message: string, slug?: string, requestId?: string): PageSaved & { status: 'refused' } {
    this.outcome.result.refused++;
    if (item.isText) return { status: 'refused', code, message };
    const put = this.putAside(item, code, message);
    if (requestId) put.requestId = requestId;
    // A managed brain writes its failed pages again by itself, and keeps the position until then. This one is tried again from `aside`.
    if (slug) this.managed?.holdSlugs([slug]);
    return { status: 'refused', code, message };
  }

  /** Runs one item's write. An error about this item alone sets it aside; any other ends the run. */
  private async attempt<T>(item: { item: string; part?: string; isText?: true }, slug: string | undefined, write: () => Promise<T>): Promise<T | (PageSaved & { status: 'refused' })> {
    try { return await write(); } catch (error) {
      const { scope, code, message } = classifyConnectorError(error);
      if (collectorStopOf(error, this.signal) || scope !== 'item' || isRetryableConnError(error)) throw error;
      return this.refuse(item, code, message, slug, error instanceof OperationError ? error.writeRequest?.request_id : undefined);
    }
  }

  /** What became of an accepted write, counted once it is in. A deletion that failed stays `pending`: the position waits for it. */
  private became({ slug, writeId }: OpenWrite): 'pending' | 'committed' | 'purged' | 'failed' {
    const became = writeId ? this.managed!.writeOutcome(writeId) : this.managed!.pendingSlugs().has(slug) ? 'pending' : 'committed';
    if (became === 'committed') this.outcome.result[writeId ? 'saved' : 'deleted']++;
    return became;
  }

  /** Before anything new about an item: its open write lands first, and what comes now decides whether the item stays set aside. */
  private async supersede(item: string): Promise<void> {
    const write = this.open.get(item);
    if (!write) return;
    await this.landed();
    this.open.delete(item);
    this.became(write);
  }

  /** Waits until what was accepted is in, earlier runs included, so that the pages of an item are all there to be found. */
  private async landed(): Promise<void> {
    if (!this.managed) return;
    await this.managed.drainPending();
    const open = await this.engine.executeRaw(`SELECT 1 FROM persistence_requests WHERE source_id=$1 AND source_incarnation=$2::uuid AND intent->>'kind' IN ('connector_v2_import','connector_v2_delete') AND NOT (state = ANY($3::text[])) LIMIT 1`,
      [this.row.id, this.row.incarnation, [...TERMINAL_STATES]]);
    if (open.length) throw new ConnectorWaitBudgetStop();
  }

  private async savePage(page: CollectorPage & { isText?: true }): Promise<PageSaved> {
    await this.check();
    await this.supersede(page.item);
    const { engine, managed, row: { id } } = this;
    const { result, summary } = this.outcome;
    const wanted = slugifyPath(page.path);
    const problem = pageProblem(page) ?? (wanted.split('/').length === page.path.split('/').length ? null : { code: 'invalid_path', message: 'A part of the path has no letter or digit.' });
    if (problem) return this.refuse(page, problem.code, problem.message);
    const markdown = withItem({ ...page, markdown: pageWithoutMarks(page.markdown) }, this.source.account.service);
    if (markdown === null) return this.refuse(page, 'invalid_page', 'The page has no header, or one that can\'t name its item.');
    if (managed?.pendingSlugs().has(wanted)) await this.landed();
    return this.attempt(page, wanted, async (): Promise<PageSaved> => {
      if (await purgedPageOfItem(engine, id, markdown, wanted)) { this.forget(page.item); return { status: 'removed_by_owner' }; }
      const own = await this.pagesOf(page.item);
      const there = own.find(known => known.live) ?? own[0];
      const path = there ? pathOf(there) : page.path;
      const slug = slugifyPath(path);
      if (!there && (await engine.executeRaw('SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2', [id, slug])).length)
        return this.refuse(page, 'path_taken', `The page ${slug} shows something else.`);
      const retireReason = `the item changed at ${this.source.account.service}`;
      let saved: PageSaved;
      if (managed) {
        const failed = this.aside.get(page.item)?.requestId;
        if (failed) await writeHeldRetryPointer(engine, id, failed);
        const before = there ? await managed.page(slug) : null;
        const done = await managed.importMarkdown(path, markdown, page.item, there?.headless && (async () => (await this.withoutHeader(page.item)).some(known => known.slug === slug)));
        if (done.purged) { this.forget(page.item); return { status: 'removed_by_owner' }; }
        if (done.status === 'imported') {
          summary.chunksCreated += done.chunks;
          summary.pagesAffected.push(slug);
          if (done.created) summary.added++;
          else {
            summary.modified++;
            if (!before || !isReadAlready(before, markdown, path)) summary.factsRetired += (await retireFactsFromPage(engine, { sourceId: id, slug, reason: retireReason, managed: true })).retired;
          }
        }
        if (done.pending) this.open.set(page.item, { slug, writeId: done.writeId!, part: page.part });
        saved = { status: done.pending ? 'pending' : done.status === 'imported' ? 'saved' : 'unchanged', slug };
      } else saved = { status: await publishConnectorPage(this.ctx, { relPath: path, markdown, commitMessage: '', privateMessage: '', retireReason, factsFollowText: true }) === 'unchanged' ? 'unchanged' : 'saved', slug };
      if (saved.status !== 'pending') { this.forget(page.item); result[saved.status as 'saved' | 'unchanged']++; }
      return saved;
    });
  }

  /** As the owner's own machine, which is what the journal takes appended text from. The text stays the connector's: an append never raises what a page is trusted with. */
  private get owner(): OperationContext {
    return { engine: this.engine, config: loadConfig() ?? { engine: this.engine.kind }, logger: SILENT, dryRun: false, remote: false, sourceId: this.row.id };
  }

  private async outcomeOf(requestId: string): Promise<AdditionOutcome> {
    if (!isWriteRequestId(requestId)) throw new TypeError('The request ID of an addition is a UUID.');
    await initializeLocalPersistence(this.owner);
    const row = await getWriteRequest(this.engine, await requestPrincipalForContext(this.owner), requestId);
    return !row || row.source_id !== this.row.id ? 'none' : row.state === 'committed' ? 'committed' : isTerminalWriteState(row.state) ? 'ended' : 'pending';
  }

  /**
   * The head is saved as a page of its own first, then the text goes onto it through the write journal, which adds it
   * once for its request ID. It returns only when the text is in or turned down, so that no position passes it.
   */
  private async addText({ head, text, requestId, ...addition }: CollectorAddition): Promise<TextAdded> {
    const of = { ...addition, isText: true as const };
    await this.check();
    const earlier = await this.outcomeOf(requestId);
    await this.supersede(of.item);
    const { result, summary } = this.outcome;
    let page = await this.ownPage(of.item);
    if (earlier === 'committed') {
      if (page) await markRendered(this.engine, COLLECTOR_KIND, this.row.id, page.slug);
      this.forget(of.item);
      result.unchanged++;
      return { status: 'unchanged', slug: page?.slug ?? slugifyPath(of.path) };
    }
    const made = !page;
    const deleted = made ? (await this.pagesOf(of.item))[0] : undefined;
    if (deleted) return { status: 'deleted', slug: deleted.slug };
    if (!page || of.private && !await this.isPrivate(page.slug)) {
      const saved = await this.savePage({ ...of, markdown: page ? (await this.page(of.item))! : head });
      if (!('slug' in saved) || saved.status === 'exists') return saved;
      await this.supersede(of.item);
      page = await this.ownPage(of.item);
      if (!page || of.private && !await this.isPrivate(page.slug)) return this.refuse(of, 'write_failed', 'The brain accepted the page and then could not write it.');
    }
    const { slug } = page;
    return this.attempt(of, undefined, async (): Promise<PageSaved> => {
      for (const until = Date.now() + connectorWaitBudget.ms; ;) {
        await this.check();
        let error: unknown;
        try { await admitPageAppend(this.owner, { slug, source_id: this.row.id, text: withoutMarks(text), request_id: requestId, region: 'truth' }); } catch (thrown) { error = thrown; }
        const became = await this.outcomeOf(requestId);
        if (became === 'committed') break;
        if (became !== 'pending') {
          if (error) throw error;
          return this.refuse(of, 'write_failed', 'The brain did not add the text.');
        }
        if (Date.now() > until) throw new ConnectorWaitBudgetStop();
      }
      await markRendered(this.engine, COLLECTOR_KIND, this.row.id, slug);
      this.forget(of.item);
      // The journal looks for facts in what it added and makes it searchable.
      summary.pagesAffected = summary.pagesAffected.filter(affected => affected !== slug);
      if (!made) { result.saved++; summary.modified++; }
      return { status: 'saved', slug };
    });
  }

  private async isPrivate(slug: string): Promise<boolean> {
    return (await this.engine.executeRaw(`SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL AND frontmatter->>'visibility' = 'private'`, [this.row.id, slug])).length > 0;
  }

  /** The pages that were made for an item, deleted ones too. One that was saved without its header, as an agent may do, names no item any more. */
  private async pagesOf(item: string): Promise<Array<ItemPage>> {
    const own = (await pagesNamingItem(this.engine, this.row.id, 'collector_item', item)).filter(page => page.own);
    if (own.some(page => page.live)) return own;
    return [...own, ...await this.withoutHeader(item)];
  }

  private async withoutHeader(item: string): Promise<ItemPage[]> {
    if (!this.headless) {
      this.headless = new Map();
      for (const page of await collectorPagesWithoutHeader(this.engine, this.row.id)) this.headless.set(page.item, [...this.headless.get(page.item) ?? [], page.slug]);
    }
    const slugs = this.headless.get(item);
    return slugs ? (await collectorPagesWithoutHeader(this.engine, this.row.id, slugs)).filter(page => page.item === item).map(page => ({ ...page, headless: true })) : [];
  }

  private async ownPage(item: string): Promise<ItemPage | undefined> {
    const find = async () => (await this.pagesOf(item)).find(page => page.live);
    const page = await find();
    if (page && !this.managed?.pendingSlugs().has(page.slug)) return page;
    await this.landed();
    return find();
  }

  private async page(item: string, asItStands = false): Promise<string | null> {
    await this.check();
    const own = await this.ownPage(item);
    const page = own && await storedConnectorPage(this.engine, this.row.id, own.slug, 'collector page read');
    return page ? serializePageToMarkdown(asItStands ? page : await pageAsRendered(this.engine, page, COLLECTOR_KIND), await this.engine.getTags(page.slug, { sourceId: this.row.id })) : null;
  }

  /** Only once it is in the brain: until then a position that passed the item has nothing else to remember it by. */
  private forget(item: string): void { if (this.aside.delete(item)) this.changed = true; }

  private async takeAway(item: string, proof: DeletionProof): Promise<PageDeleted> {
    if (proof !== 'service_deleted' && proof !== 'read_empty') throw new TypeError('A page is deleted only when the service said so.');
    await this.check();
    await this.supersede(item);
    const page = await this.ownPage(item);
    if (!page) { this.forget(item); return { status: 'absent' }; }
    const { slug } = page;
    return this.attempt({ item }, slug, async (): Promise<PageDeleted> => {
      const stored = await storedConnectorPage(this.engine, this.row.id, slug, 'collector page taken away');
      if (stored && await hasSomebodysText(this.engine, stored, COLLECTOR_KIND)) return this.keepForNotes(item, pathOf(page), stored);
      await deleteConnectorPage(this.ctx, pathOf(page), '', `the item was deleted at ${this.source.account.service}`);
      if (this.managed?.pendingSlugs().has(slug)) { this.open.set(item, { slug }); return { status: 'pending', slug }; }
      this.forget(item);
      this.outcome.result.deleted++;
      return { status: 'deleted', slug };
    });
  }

  private async keepForNotes(item: string, path: string, stored: Page): Promise<PageDeleted> {
    const { slug } = stored, { collector_part: part, visibility } = stored.frontmatter;
    const left = withoutItsItem(await pageAsRendered(this.engine, stored, COLLECTOR_KIND), this.source.account.service);
    const saved = await this.savePage({ item, path, markdown: serializePageToMarkdown(left, await this.engine.getTags(slug, { sourceId: this.row.id })), private: visibility === 'private', ...(typeof part === 'string' ? { part } : {}) });
    if (saved.status === 'refused') return saved;
    if (saved.status === 'removed_by_owner') return { status: 'absent' };
    return { status: saved.status === 'pending' ? 'pending' : 'kept', slug };
  }

  private async *items(part?: string): AsyncGenerator<SavedItem> {
    for (let after = ''; ;) {
      const rows = await this.engine.executeRaw<{ slug: string; item: string; part: string | null }>(`SELECT slug, frontmatter->>'collector_item' AS item, frontmatter->>'collector_part' AS part FROM pages
        WHERE source_id=$1 AND deleted_at IS NULL AND slug > $2 AND frontmatter->>'collector_item' IS NOT NULL AND ($3::text IS NULL OR frontmatter->>'collector_part' = $3) ORDER BY slug LIMIT 500`, [this.row.id, after, part ?? null]);
      for (const row of rows) yield { item: row.item, slug: row.slug, ...(row.part === null ? {} : { part: row.part }) };
      if (rows.length < 500) return;
      after = rows.at(-1)!.slug;
    }
  }
}
