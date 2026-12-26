/**
 * Retire the facts extracted from a connector page whose source item changed
 * or was deleted upstream (D5, autoplan T1/T21). Selection is by provenance:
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
 *  - managed brains: each affected fenced page is re-published through the
 *    coordinator with its rows struck (one page write per page, revision
 *    checked), so the door commits the strike before the database changes; a
 *    fact about a page a connector writes, which has no row, is expired in the
 *    database through the coordinator.
 */
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { keptFactSql, type KeepFacts } from '../trust/tier.ts';
import { openToAll } from './owned-facts.ts';
import { connectorPages } from './connector-pages.ts';
import { factTextGone } from './filed-facts.ts';

/** `closed`: public facts ended because not everyone may read the page. */
export interface RetireFactsResult { retired: number; pages: string[]; failed: number; closed: boolean }

/** The backstop session id a connector page's facts are extracted under. */
export const connectorFactsSession = (sourceId: string, slug: string) => `connector:${sourceId}:${slug}`;

/** The facts.source of what a sync extracts from a page. A fact saved with remember carries the person's own, also under the page's session. */
const CONNECTOR_FACT_SOURCE = 'sync:import';

/** factTextGone for one update. Text that was only added takes nothing away, so then no fact is looked at. */
function textGone(before: string, after: string): (fact: string) => boolean {
  const left = new Set(after.split('\n'));
  return before.split('\n').every(line => left.has(line)) ? () => false : fact => factTextGone(fact, before, after);
}

interface FactRow { id: number; row_num: number | null; source_markdown_slug: string | null; entity_slug: string | null; fact: string; source: string | null; visibility: string }

interface EndingFacts { sourceId: string; slug: string;
  /** The newest fact when the new text was stored, for a record of an older gbrain (facts/owed.ts). */ upTo?: string;
  /** What the page's text was and is, for an update: only the facts whose text is gone end (#13133). */ change?: { before: string; after: string };
  /** The update that is on its way closes the page. */ closing?: boolean }

const keptFor = (open: boolean): KeepFacts => open ? 'confirmed' : 'confirmed_private';

/** The facts that end with the page or with its update. */
export async function factsToEnd(engine: BrainEngine, input: EndingFacts): Promise<{ rows: FactRow[]; closed: boolean }> {
  const pattern = `${input.slug.replace(/[\\%_]/g, m => `\\${m}`)} %`;
  // A public fact ends with a page that not everyone may read, as a new read would store it private (#13276).
  const open = !input.closing && await openToAll(engine, input.sourceId, input.slug);
  const all = await engine.executeRaw<FactRow>(`SELECT id,row_num,source_markdown_slug,entity_slug,fact,source,visibility FROM facts
    WHERE source_id=$1 AND expired_at IS NULL AND (source_session=$2 AND source='${CONNECTOR_FACT_SOURCE}' OR context=$3 OR context LIKE $4) AND NOT ${keptFactSql(keptFor(open), 'facts')}
      AND ($5::bigint IS NULL OR id <= $5::bigint) ORDER BY id`, [input.sourceId, connectorFactsSession(input.sourceId, input.slug), input.slug, pattern, input.upTo ?? null]);
  const { change } = input;
  const gone = change ? textGone(change.before, change.after) : () => true;
  const rows = all.filter(row => !open && row.visibility === 'world' || gone(row.fact));
  return { rows, closed: !open && rows.some(row => row.visibility === 'world') };
}

/** `ids`: what `factsToEnd` chose when the new text was stored, so facts another run read from it, or kept, stay. */
export async function retireFactsFromPage(engine: BrainEngine, input: EndingFacts & { reason: string; managed: boolean; ctx?: OperationContext; ids?: readonly number[] }): Promise<RetireFactsResult> {
  const keep = keptFor(!input.closing && await openToAll(engine, input.sourceId, input.slug));
  const { rows, closed } = !input.ids ? await factsToEnd(engine, input) : { closed: false, rows: !input.ids.length ? [] : await engine.executeRaw<FactRow>(
    `SELECT id,row_num,source_markdown_slug,entity_slug,fact,source,visibility FROM facts WHERE id=ANY($1::bigint[]) AND source_id=$2 AND expired_at IS NULL AND NOT ${keptFactSql(keep, 'facts')} ORDER BY id`, [[...input.ids], input.sourceId]) };
  const result: RetireFactsResult = { retired: 0, pages: [], failed: 0, closed };
  if (!rows.length) return result;
  if (!input.managed) {
    const { forgetFactInFence } = await import('./forget.ts');
    for (const row of rows) {
      const out = await forgetFactInFence(engine, Number(row.id), { sourceId: input.sourceId, retired: input.reason, keep });
      if (out.ok) result.retired++;
      else if (out.path !== 'already_expired') result.failed++;
      if (out.ok && row.source_markdown_slug && !result.pages.includes(row.source_markdown_slug)) result.pages.push(row.source_markdown_slug);
    }
    return result;
  }
  const [{ retireConnectorFacts }, { endFactRow }] = await Promise.all([import('../persistence/connector-fact-retirement.ts'), import('./fence-in-place.ts')]);
  const inDatabase = await connectorPages(engine, input.sourceId, rows.flatMap(row => row.row_num === null && row.entity_slug ? [row.entity_slug] : []));
  const pageOf = (row: FactRow) => row.row_num !== null ? row.source_markdown_slug : row.entity_slug && inDatabase.has(row.entity_slug) ? row.entity_slug : null;
  const placed = rows.filter(row => pageOf(row) && row.source !== null);
  result.failed += rows.length - placed.length;
  for (const rowsOfPage of Map.groupBy(placed, row => JSON.stringify([pageOf(row), row.source])).values()) {
    const page = pageOf(rowsOfPage[0]!)!;
    const held = (await engine.readPageSnapshot(page, { sourceId: input.sourceId }))?.page;
    // A row that cannot be ended counts as failed and stays: a retirement that refuses would stop the whole sync.
    const group = rowsOfPage.filter(row => row.row_num === null || held && !isSegmentedPage(held)
      && endFactRow(held.compiled_truth ?? '', Number(row.row_num), fact => ({ ...fact, active: false }), { slug: page, fact: row }) !== null);
    result.failed += rowsOfPage.length - group.length;
    if (!group.length) continue;
    const out = await retireConnectorFacts(engine, input.sourceId, page, { factSource: group[0]!.source!, factIds: group.map(row => Number(row.id)), note: `retired: ${input.reason}`, keep });
    const retired = Number(out.facts_retired ?? 0);
    result.retired += retired;
    result.failed += group.length - retired;
    if (retired && group.some(row => row.row_num !== null) && !result.pages.includes(page)) result.pages.push(page);
  }
  return result;
}
