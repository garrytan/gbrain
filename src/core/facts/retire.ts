/**
 * Retire the facts extracted from a connector page whose source item changed
 * or was deleted upstream (D5, autoplan T1/T21). New items never retire
 * a fact; an edit or a deletion inside a page retires every fact the page had
 * and has the page read again (#13133). Selection is by provenance:
 * active facts in the source whose session is the page's extraction session or
 * whose context names the page. Each is expired with `valid_until` at the run
 * time and struck where it is fenced — on an entity page or the connector page
 * itself — with a `retired: <reason>` marker. This is not a withdrawal: a
 * re-extraction of the current content may assert the claim again. A fact the
 * person confirmed is theirs and is never retired; it becomes private with its page.
 *
 *  - unmanaged brains (the default keyless install, and unmanaged repo
 *    brains): the existing fence-strike path, `forgetFactInFence` in its
 *    retirement mode, which strikes the fence file and row or expires a
 *    fence-less row in the database;
 *  - managed brains: one coordinated retire_connector_facts request per page
 *    that holds the facts, and one for the facts filed on no page.
 */
import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { CONVERSATION_FACTS_SOURCE_PREFIX } from './audit-sources.ts';

export interface RetireFactsResult { retired: number; pages: string[]; failed: number }

/** The source column of every fact a connector page's extraction writes. */
export const CONNECTOR_FACT_SOURCE = 'sync:import';

/** Whether the fact came from a connector page, so an edit of its message may retire it. */
export const extractedFromPage = (fact: { source_session?: string | null } | null) =>
  [CONVERSATION_FACTS_SOURCE_PREFIX, 'connector'].some(lane => fact?.source_session?.startsWith(`${lane}:`) === true);

/** SQL: a person confirmed the fact. No edit, deletion or new read of the page it came from takes it away. */
export const CONFIRMED_FACT_SQL = "COALESCE(trust_tier, '') IN ('user_confirmed', 'operator_curated')";

/** The backstop session id a connector page's facts are extracted under. */
export const connectorFactsSession = (sourceId: string, slug: string) => `connector:${sourceId}:${slug}`;

/**
 * Whether an update left the text an extraction already read as it was: a day that only gained whole items (`onlyGrew`),
 * or a page that only gained lines at its end.
 */
function onlyAdded(before: string, after: string, onlyGrew?: ConnectorUpdate['onlyGrew']): boolean {
  if (before.trim() === after.trim()) return true;
  return onlyGrew ? onlyGrew(before, after) : after.startsWith(before) && after[before.length] === '\n';
}

/** The command that reads a page whole, for one whose edit was not read again in full. */
export const rereadCommand = (sourceId: string, slug: string) => `gbrain extract-conversation-facts --source-id ${sourceId} --slug ${slug}`;

export interface ConnectorUpdate {
  sourceId: string;
  /** The stored page the update replaced. */
  before: Pick<Page, 'id' | 'compiled_truth' | 'body_storage'>;
  after: string;
  onlyGrew?: (before: string, after: string) => boolean;
  /** Who may read the page changed: its facts were written for its earlier readers. */
  readersChanged?: boolean;
}

const stripped = () => import('./durable-coverage.ts').then(m => m.stripProtectedFencesForLlmExtraction);
const watermark = () => import('../extraction-watermark.ts');

/** Whether an update edited or deleted something its page said, or changed who may read it. */
async function rewrites(update: ConnectorUpdate): Promise<boolean> {
  const strip = await stripped();
  return update.readersChanged === true || !onlyAdded(strip(update.before.compiled_truth), strip(update.after), update.onlyGrew);
}

/**
 * Records what an accepted update of a connector page means for its facts, in the transaction that queues the page's
 * extraction. An edit or a deletion marks the page unread: the facts it had are retired (retireRewrittenPage) and the
 * extraction reads its text again. New items never retire a fact; one placed inside the text already read moves the
 * extraction's start back to it. Returns whether the page was marked.
 */
export async function recordConnectorUpdate(db: BrainEngine, update: ConnectorUpdate): Promise<boolean> {
  const { before, sourceId } = update;
  const pageId = Number(before.id);
  const [strip, { markPageUnread, rewindWatermark }] = await Promise.all([stripped(), watermark()]);
  if (await rewrites(update)) {
    await markPageUnread(db, pageId, sourceId);
    return true;
  }
  const old = strip(before.compiled_truth), text = strip(update.after);
  if (!isSegmentedPage(before) && !text.startsWith(old.trimEnd())) await rewindWatermark(db, pageId, old, text);
  return false;
}

/**
 * Stores an update of a page an unmanaged source has already. An edited page is marked unread first, so a stop before
 * recordConnectorUpdate leaves the old facts to the next run; an import that stores nothing takes the mark back.
 */
export async function importConnectorUpdate<R extends { status: string }>(engine: BrainEngine, update: (ConnectorUpdate & { slug: string }) | null, run: () => Promise<R>): Promise<R> {
  const undo = update && await rewrites(update)
    ? await (await watermark()).markBeforeImport(engine, { id: Number(update.before.id), slug: update.slug }, update.sourceId, connectorFactsSession(update.sourceId, update.slug)) : null;
  let stored = false;
  try {
    const result = await run();
    stored = result.status === 'imported';
    return result;
  } finally {
    if (undo && !stored) await undo().catch(error => process.stderr.write(`[facts] ${update!.slug} stays marked for a new read: ${error instanceof Error ? error.message : String(error)}\n`));
  }
}

/** #9552: the connectors whose imports queue fact extraction, as an unmanaged sync does; never Google mail or GitHub. */
export function factsConnector(connector: string): boolean {
  return connector === 'slack' || connector === 'meetings' || connector === 'imessage';
}

/**
 * What a managed publication of a connector page means for its facts: `record` runs once the new text is installed, in the
 * same transaction. A page that became private loses the facts written for its earlier readers, so its text is read again.
 */
export async function connectorPublicationUpdate(engine: BrainEngine, connector: string, sourceId: string, before: Page | undefined,
  after: Pick<Page, 'compiled_truth' | 'frontmatter'>): Promise<{ becamePrivate: boolean; restored?: boolean; record?: (tx: BrainEngine) => Promise<unknown> }> {
  const becamePrivate = after.frontmatter.visibility === 'private' && before?.frontmatter.visibility !== 'private';
  const { probeDerivedCoverageSchemaSql } = await import('../engine-sql/derived-coverage.ts');
  if (!before || !factsConnector(connector) || !await probeDerivedCoverageSchemaSql(engine).catch(() => false)) return { becamePrivate };
  // A page that comes back lost its facts when it was deleted.
  if (before.deleted_at) return { becamePrivate, restored: true, record: async tx => (await watermark()).markPageUnread(tx, Number(before.id), sourceId) };
  const onlyGrew = connector === 'slack' ? (await import('../slack/render.ts')).slackDayOnlyGrew : undefined;
  return { becamePrivate, record: tx => recordConnectorUpdate(tx, { sourceId, before, after: after.compiled_truth, readersChanged: becamePrivate, onlyGrew }) };
}

/**
 * Retires the facts a page had before its last edit, and makes the confirmed ones private with a page that became private.
 * The sync runs it right after the publication and the extraction runs it before it reads, so a stop in between leaves
 * nothing behind; facts written since the edit are never touched. Throws while an old fact could not be retired.
 */
export async function retireRewrittenPage(engine: BrainEngine, sourceId: string, slug: string, reason = 'changed upstream'): Promise<RetireFactsResult> {
  const mark = await (await watermark()).readUnreadMark(engine, sourceId, slug);
  if (!mark) return { retired: 0, pages: [], failed: 0 };
  const { readManagedMode } = await import('../persistence/managed-mode.ts');
  const input = { sourceId, slug, reason, managed: await readManagedMode(engine) };
  if (mark.pagePrivate) await retireFactsFromPage(engine, { ...input, makePrivate: true });
  const result = await retireFactsFromPage(engine, { ...input, through: mark.factsThrough });
  const left = result.failed ? (await pageFacts(engine, sourceId, slug, { through: mark.factsThrough })).length : 0;
  if (left) throw new Error(`${left} old fact(s) of ${slug} could not be removed`);
  return result;
}

export interface ConnectorPageRead {
  /** The page's mark when the read began. */
  token: string | null;
  /** Whether the page still says what is being read, with no edit since. A managed brain's publication checks that itself. */
  current(): Promise<boolean>;
  /** Takes back facts this read wrote before the page changed. */
  discard(factIds: readonly number[]): Promise<unknown>;
}

/** One extraction of a connector page: a read that began before an edit is thrown away. */
export async function beginConnectorPageRead(engine: BrainEngine, sourceId: string, slug: string, body: string): Promise<ConnectorPageRead> {
  const [strip, { readUnreadMark }, { readManagedMode }] = await Promise.all([stripped(), watermark(), import('../persistence/managed-mode.ts')]);
  const tokenNow = async () => (await readUnreadMark(engine, sourceId, slug))?.token ?? null;
  const textNow = async () => strip((await engine.getPage(slug, { sourceId }))?.compiled_truth ?? '').trimEnd();
  const token = await tokenNow(), text = strip(body).trimEnd();
  const managed = await readManagedMode(engine);
  const began = managed || await textNow() === text;
  return { token,
    current: async () => managed || began && await tokenNow() === token && (await textNow()).startsWith(text),
    discard: factIds => retireFactsFromPage(engine, { sourceId, slug, reason: 'changed upstream', managed, only: factIds }) };
}

interface FactRow { id: number; row_num: number | null; source_markdown_slug: string | null; source: string }

/**
 * The active facts an extraction of the page wrote (the sync's own, or `gbrain extract-conversation-facts`), up to fact
 * `through`: those nobody confirmed, or the confirmed public ones (`confirmed`). Facts saved any other way (remember) carry another source.
 */
async function pageFacts(engine: BrainEngine, sourceId: string, slug: string, opts: { through?: number; confirmed?: boolean } = {}): Promise<FactRow[]> {
  const pattern = `${slug.replace(/[\\%_]/g, m => `\\${m}`)} %`;
  return engine.executeRaw<FactRow>(`SELECT id,row_num,source_markdown_slug,source FROM facts
    WHERE source_id=$1 AND expired_at IS NULL AND (source_session = ANY($2::text[]) OR (source=$5 AND (context=$3 OR context LIKE $4))) AND ($6::bigint IS NULL OR id <= $6)
      AND ${opts.confirmed ? `${CONFIRMED_FACT_SQL} AND visibility='world'` : `NOT ${CONFIRMED_FACT_SQL}`}
    ORDER BY id`, [sourceId, [connectorFactsSession(sourceId, slug), `${CONVERSATION_FACTS_SOURCE_PREFIX}:${slug}`], slug, pattern, CONNECTOR_FACT_SOURCE, opts.through ?? null]);
}

export async function retireFactsFromPage(engine: BrainEngine, input: { sourceId: string; slug: string; reason: string; managed: boolean; through?: number; only?: readonly number[]; makePrivate?: true }): Promise<RetireFactsResult> {
  const rows = (await pageFacts(engine, input.sourceId, input.slug, { through: input.through, confirmed: input.makePrivate })).filter(row => !input.only || input.only.includes(Number(row.id)));
  const result: RetireFactsResult = { retired: 0, pages: [], failed: 0 };
  if (!rows.length) return result;
  if (!input.managed) {
    const { forgetFactInFence } = await import('./forget.ts');
    for (const row of rows) {
      const out = await forgetFactInFence(engine, Number(row.id), { sourceId: input.sourceId, ...(input.makePrivate ? { makePrivate: true } : { retired: input.reason }) });
      if (out.ok) result.retired++;
      else if (out.path !== 'already_expired') result.failed++;
      if (out.ok && row.source_markdown_slug && !result.pages.includes(row.source_markdown_slug)) result.pages.push(row.source_markdown_slug);
    }
    return result;
  }
  const { retireConnectorFacts } = await import('../persistence/connector-fact-retirement.ts');
  const groups = new Map<string, { page: string | null; source: string; ids: number[] }>();
  for (const row of rows) {
    const page = row.row_num === null ? null : row.source_markdown_slug;
    const key = JSON.stringify([page, row.source]);
    const group = groups.get(key) ?? { page, source: row.source, ids: [] };
    group.ids.push(Number(row.id));
    groups.set(key, group);
  }
  for (const { page, source, ids } of groups.values()) {
    const out = await retireConnectorFacts(engine, input.sourceId, page ?? input.slug,
      { factSource: source, factIds: ids, note: `retired: ${input.reason}`, ...(input.makePrivate ? { makePrivate: true } : {}), ...(page === null ? { unfiled: true } : {}) });
    const retired = Number(out.facts_retired ?? 0);
    result.retired += retired;
    result.failed += ids.length - retired;
    if (page !== null && retired) result.pages.push(page);
  }
  return result;
}
