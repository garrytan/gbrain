/**
 * Pages a connector writes (Google, GitHub, meetings, Slack, iMessage, Apple Contacts, published works) take no new fact
 * rows: a fact about one is saved in the facts table only, never in the page's text, which is what the connector puts
 * into the page's file at the next change. A `## Facts` table such a page already has stays, is still read, and its rows
 * are still struck by forget and supersession.
 */
import type { BrainEngine } from '../engine.ts';
import { connectorPageSql } from '../persistence/connector-kinds.ts';
import { databaseOnlyNote } from '../persistence/database-only-note.ts';

export const CONNECTOR_PAGE_FACT_NOTE = databaseOnlyNote('it is about a page a connector writes', 'fact');

/** Which of `slugs` are live pages of the source that its connector writes. */
export async function connectorPages(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slugs: readonly string[]): Promise<Set<string>> {
  if (!slugs.length) return new Set();
  const rows = await engine.executeRaw<{ slug: string }>(`SELECT p.slug FROM pages p JOIN sources s ON s.id = p.source_id
    WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND p.deleted_at IS NULL AND ${connectorPageSql('p', 's')}`, [sourceId, [...slugs]]);
  return new Set(rows.map(row => row.slug));
}

/** Whether `slug` is a live page the source's connector writes. */
export async function isConnectorPage(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug: string): Promise<boolean> {
  return (await connectorPages(engine, sourceId, [slug])).has(slug);
}
