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
 *    checked), so the door commits the strike before the database changes.
 */
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import { keptFactSql } from '../trust/tier.ts';
import { openToAll } from './owned-facts.ts';

export interface RetireFactsResult { retired: number; pages: string[]; failed: number }

/** The backstop session id a connector page's facts are extracted under. */
export const connectorFactsSession = (sourceId: string, slug: string) => `connector:${sourceId}:${slug}`;

/** The facts.source of what a sync extracts from a page. A fact saved with remember carries the person's own, also under the page's session. */
const CONNECTOR_FACT_SOURCE = 'sync:import';

interface FactRow { id: number; row_num: number | null; source_markdown_slug: string | null; source: string }

export async function retireFactsFromPage(engine: BrainEngine, input: { sourceId: string; slug: string; reason: string; managed: boolean; ctx?: OperationContext }): Promise<RetireFactsResult> {
  const pattern = `${input.slug.replace(/[\\%_]/g, m => `\\${m}`)} %`;
  // A public fact ends with a page that not everyone may read, as a new read would store it private (#13276).
  const keep = await openToAll(engine, input.sourceId, input.slug) ? 'confirmed' : 'confirmed_private';
  const rows = await engine.executeRaw<FactRow>(`SELECT id,row_num,source_markdown_slug,source FROM facts
    WHERE source_id=$1 AND expired_at IS NULL AND (source_session=$2 AND source='${CONNECTOR_FACT_SOURCE}' OR context=$3 OR context LIKE $4) AND NOT ${keptFactSql(keep, 'facts')}
    ORDER BY id`, [input.sourceId, connectorFactsSession(input.sourceId, input.slug), input.slug, pattern]);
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
  const { retireConnectorFacts } = await import('../persistence/connector-fact-retirement.ts');
  const filed = rows.filter(row => row.row_num !== null && row.source_markdown_slug);
  result.failed += rows.length - filed.length;
  for (const group of Map.groupBy(filed, row => JSON.stringify([row.source_markdown_slug, row.source])).values()) {
    const page = group[0]!.source_markdown_slug!;
    const out = await retireConnectorFacts(engine, input.sourceId, page, { factSource: group[0]!.source, factIds: group.map(row => Number(row.id)), note: `retired: ${input.reason}`, keep });
    const retired = Number(out.facts_retired ?? 0);
    result.retired += retired;
    result.failed += group.length - retired;
    if (retired && !result.pages.includes(page)) result.pages.push(page);
  }
  return result;
}
