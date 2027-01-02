/**
 * Retire the facts extracted from a connector page whose source item changed
 * or was deleted upstream (D5, autoplan T1/T21). Selection is by provenance:
 * active facts in the source whose session is the page's extraction session or
 * whose context names the page. Each is expired with `valid_until` at the run
 * time and struck where it is fenced — on an entity page or the connector page
 * itself — with a `retired: <reason>` marker. This is not a withdrawal: a
 * re-extraction of the current content may assert the claim again. A fact that
 * another live page states too stays, as if it had been read there (#13291).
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
import { hasPageFactsToPassOn, passOnPageFacts } from '../engine-sql/restated-facts.ts';
import { maintenanceAttribution, withWriteAttribution } from '../persistence/attribution.ts';
import { withCoordinatedWrite } from '../persistence/context.ts';
import { keptFactSql } from '../trust/tier.ts';
import { openToAll } from './owned-facts.ts';
import { connectorPages } from './connector-pages.ts';

export interface RetireFactsResult { retired: number; pages: string[]; failed: number }

/** The backstop session id a connector page's facts are extracted under. */
export const connectorFactsSession = (sourceId: string, slug: string) => `connector:${sourceId}:${slug}`;

/** The facts.source of what a sync extracts from a page. A fact saved with remember carries the person's own, also under the page's session. */
const CONNECTOR_FACT_SOURCE = 'sync:import';

interface FactRow { id: number; row_num: number | null; source_markdown_slug: string | null; entity_slug: string | null; fact: string; source: string | null }

/** Another live page may state these facts too: they pass to it, and the page no longer counts as stating a fact of another one. */
async function passOn(engine: BrainEngine, { sourceId, slug, managed }: { sourceId: string; slug: string; managed: boolean }, facts: number[]): Promise<number[]> {
  if (!await hasPageFactsToPassOn(engine.executeRaw.bind(engine), sourceId, slug, facts)) return [];
  const attribution = await maintenanceAttribution(engine);
  return engine.transaction(tx => {
    const run = () => passOnPageFacts(tx.executeRaw.bind(tx), sourceId, slug, facts);
    return managed ? withCoordinatedWrite(tx, [sourceId], run, attribution) : withWriteAttribution(tx, attribution, run);
  });
}

/** `upTo`: the newest fact when the new text was stored, so facts another run read from it stay (facts/owed.ts). */
export async function retireFactsFromPage(engine: BrainEngine, input: { sourceId: string; slug: string; reason: string; managed: boolean; ctx?: OperationContext; upTo?: string }): Promise<RetireFactsResult> {
  const pattern = `${input.slug.replace(/[\\%_]/g, m => `\\${m}`)} %`;
  // A public fact ends with a page that not everyone may read, as a new read would store it private (#13276).
  const keep = await openToAll(engine, input.sourceId, input.slug) ? 'confirmed' : 'confirmed_private';
  const read = await engine.executeRaw<FactRow>(`SELECT id,row_num,source_markdown_slug,entity_slug,fact,source FROM facts
    WHERE source_id=$1 AND expired_at IS NULL AND (source_session=$2 AND source='${CONNECTOR_FACT_SOURCE}' OR context=$3 OR context LIKE $4) AND NOT ${keptFactSql(keep, 'facts')}
      AND ($5::bigint IS NULL OR id <= $5::bigint) ORDER BY id`, [input.sourceId, connectorFactsSession(input.sourceId, input.slug), input.slug, pattern, input.upTo ?? null]);
  const passed = await passOn(engine, input, read.map(row => Number(row.id)));
  const rows = read.filter(row => !passed.includes(Number(row.id)));
  const result: RetireFactsResult = { retired: 0, pages: [], failed: 0 };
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
    // The table a row stands in, above the timeline marker or below it (#13338): one write ends the rows of one table.
    const tableOf = (row: FactRow) => row.row_num === null ? 'database' : held && !isSegmentedPage(held)
      && (['compiled_truth', 'timeline'] as const).find(key => endFactRow(held[key] ?? '', Number(row.row_num), fact => ({ ...fact, active: false }), { slug: page, fact: row }) !== null) || null;
    for (const [table, group] of Map.groupBy(rowsOfPage, tableOf)) {
      // A row that cannot be ended counts as failed and stays: a retirement that refuses would stop the whole sync.
      if (!table) { result.failed += group.length; continue; }
      const out = await retireConnectorFacts(engine, input.sourceId, page, { factSource: group[0]!.source!, factIds: group.map(row => Number(row.id)), note: `retired: ${input.reason}`, keep });
      const retired = Number(out.facts_retired ?? 0);
      result.retired += retired;
      result.failed += group.length - retired;
      if (retired && table !== 'database' && !result.pages.includes(page)) result.pages.push(page);
    }
  }
  return result;
}
