/**
 * Retire the facts extracted from a connector page whose source item changed
 * or was deleted upstream (D5, autoplan T1/T21). New items never retire
 * a fact; an edit or a deletion inside a page retires every fact the page had
 * and has the page read again (#13133). Selection is by provenance:
 * active facts in the source whose session is the page's extraction session or
 * whose context names the page. Each is expired with `valid_until` at the run
 * time and struck where it is fenced — on an entity page or the connector page
 * itself — with a `retired: <reason>` marker. This is not a withdrawal: a
 * re-extraction of the current content may assert the claim again.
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

export interface RetireFactsResult { retired: number; pages: string[]; failed: number }

/** The source column of every fact a connector page's extraction writes. */
const CONNECTOR_FACT_SOURCE = 'sync:import';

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

export interface ConnectorUpdate {
  sourceId: string;
  /** The stored page the update replaced. */
  before: Pick<Page, 'id' | 'compiled_truth' | 'body_storage'>;
  after: string;
  onlyGrew?: (before: string, after: string) => boolean;
  /** Who may read the page changed: its facts were written for its earlier readers. */
  readersChanged?: boolean;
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
  const [{ stripProtectedFencesForLlmExtraction: strip }, { markPageUnread, rewindWatermark }] = await Promise.all([import('./durable-coverage.ts'), import('../extraction-watermark.ts')]);
  const old = strip(before.compiled_truth), text = strip(update.after);
  if (update.readersChanged || !onlyAdded(old, text, update.onlyGrew)) {
    await markPageUnread(db, pageId, sourceId);
    return true;
  }
  if (!isSegmentedPage(before) && !text.startsWith(old.trimEnd())) await rewindWatermark(db, pageId, old, text);
  return false;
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
  after: Pick<Page, 'compiled_truth' | 'frontmatter'>): Promise<{ becamePrivate: boolean; record?: (tx: BrainEngine) => Promise<unknown> }> {
  const becamePrivate = after.frontmatter.visibility === 'private' && before?.frontmatter.visibility !== 'private';
  const { probeDerivedCoverageSchemaSql } = await import('../engine-sql/derived-coverage.ts');
  if (!before || before.deleted_at || !factsConnector(connector) || !await probeDerivedCoverageSchemaSql(engine).catch(() => false)) return { becamePrivate };
  const onlyGrew = connector === 'slack' ? (await import('../slack/render.ts')).slackDayOnlyGrew : undefined;
  return { becamePrivate, record: tx => recordConnectorUpdate(tx, { sourceId, before, after: after.compiled_truth, readersChanged: becamePrivate, onlyGrew }) };
}

/**
 * Retires the facts a page had before its last edit. The sync runs it right after the publication and the extraction
 * runs it before it reads, so a stop in between leaves nothing behind; facts written since the edit are never touched.
 */
export async function retireRewrittenPage(engine: BrainEngine, sourceId: string, slug: string, reason = 'changed upstream'): Promise<RetireFactsResult> {
  const { readUnreadMark } = await import('../extraction-watermark.ts');
  const mark = await readUnreadMark(engine, sourceId, slug);
  if (!mark) return { retired: 0, pages: [], failed: 0 };
  const keep = mark.segmented ? await (await import('./backstop-segments.ts')).supportedSegmentFacts(engine, mark.pageId) : [];
  const { readManagedMode } = await import('../persistence/managed-mode.ts');
  return retireFactsFromPage(engine, { sourceId, slug, reason, managed: await readManagedMode(engine), keep, through: mark.factsThrough });
}

interface FactRow { id: number; row_num: number | null; source_markdown_slug: string | null; source: string }

/** The active facts an extraction of the page wrote. Facts saved any other way (remember) carry another source. */
async function pageFacts(engine: BrainEngine, sourceId: string, slug: string, keep: readonly number[] = [], through: number | null = null): Promise<FactRow[]> {
  const pattern = `${slug.replace(/[\\%_]/g, m => `\\${m}`)} %`;
  return engine.executeRaw<FactRow>(`SELECT id,row_num,source_markdown_slug,source FROM facts
    WHERE source_id=$1 AND expired_at IS NULL AND (source_session=$2 OR (source=$5 AND (context=$3 OR context LIKE $4))) AND NOT (id = ANY($6::int[])) AND ($7::bigint IS NULL OR id <= $7)
    ORDER BY id`, [sourceId, connectorFactsSession(sourceId, slug), slug, pattern, CONNECTOR_FACT_SOURCE, [...keep], through]);
}

export async function retireFactsFromPage(engine: BrainEngine, input: { sourceId: string; slug: string; reason: string; managed: boolean; keep?: readonly number[]; through?: number; only?: readonly number[] }): Promise<RetireFactsResult> {
  const rows = (await pageFacts(engine, input.sourceId, input.slug, input.keep, input.through)).filter(row => !input.only || input.only.includes(Number(row.id)));
  const result: RetireFactsResult = { retired: 0, pages: [], failed: 0 };
  if (!rows.length) return result;
  if (!input.managed) {
    const { forgetFactInFence } = await import('./forget.ts');
    for (const row of rows) {
      const out = await forgetFactInFence(engine, Number(row.id), { sourceId: input.sourceId, retired: input.reason });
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
      { factSource: source, factIds: ids, note: `retired: ${input.reason}`, ...(page === null ? { unfiled: true } : {}) });
    const retired = Number(out.facts_retired ?? 0);
    result.retired += retired;
    result.failed += ids.length - retired;
    if (page !== null && retired) result.pages.push(page);
  }
  return result;
}
