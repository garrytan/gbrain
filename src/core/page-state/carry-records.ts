/**
 * A page whose text now stands on another page row, because its file was renamed onto a live name, because its mail thread,
 * event or contact got a new name, or because it was a duplicate (persistence/twin-merge.ts): everything else the old row holds (facts, tags, dated entries, links, takes) goes to the
 * new one, and the old name leads to the new page (engine-sql/page-move.ts says what happens to each table).
 */
import { recordFallbackRename } from '../belief/identity.ts';
import { beliefBatchCovers, noteBelief } from '../belief/ledger.ts';
import type { BrainEngine } from '../engine.ts';
import { renewSlugAlias } from '../engine-sql/links-fence-targets.ts';
import { carryContextFacts } from '../persistence/context-facts.ts';
import { mergeSlugBindings, movePageIdReferences, recordRenameAlias } from './rename-alias.ts';

/** The rows that moved and are still there: active facts and takes of the page, and its links in any role. */
export interface MovedRecords { facts: number[]; takes: number[]; links: number[] }
interface PageKey { id: number; slug: string }

async function moves(tx: BrainEngine, sourceId: string, from: PageKey, to: PageKey): Promise<void> {
  await carryContextFacts(tx, sourceId, from.slug, to.slug);
  await renewSlugAlias(tx, sourceId, from.slug);
  await recordRenameAlias(tx, sourceId, from.slug, to.slug);
  await mergeSlugBindings(tx, sourceId, from.slug, to.slug);
  await movePageIdReferences(tx, from.id, to.id);
}

/** Moves every record of page `from` to page `to`, with both page keys held, and tells an enclosing belief batch what moved. */
export async function movePageRecords(tx: BrainEngine, sourceId: string, from: PageKey, to: PageKey): Promise<MovedRecords> {
  const ids = async (sql: string, params: unknown[]) => (await tx.executeRaw<{ id: number | string }>(sql, params)).map(row => Number(row.id));
  // The facts the page's belief stream holds: those read from its text, and those about it that no page states.
  const facts = await ids('SELECT id FROM facts WHERE source_id = $1 AND (source_markdown_slug = $2 OR (entity_slug = $2 AND source_markdown_slug IS NULL)) AND expired_at IS NULL', [sourceId, from.slug]);
  const takes = await ids('SELECT id FROM takes WHERE page_id = $1', [from.id]);
  const links = await ids('SELECT id FROM links WHERE from_page_id = $1 OR to_page_id = $1 OR origin_page_id = $1', [from.id]);
  await moves(tx, sourceId, from, to);
  const moved = {
    facts: await ids('SELECT id FROM facts WHERE id = ANY($1::bigint[]) AND COALESCE(source_markdown_slug, entity_slug) = $2 AND expired_at IS NULL ORDER BY id', [facts, to.slug]),
    takes: await ids('SELECT id FROM takes WHERE id = ANY($1::bigint[]) AND page_id = $2 ORDER BY id', [takes, to.id]),
    links: await ids('SELECT id FROM links WHERE id = ANY($1::bigint[]) ORDER BY id', [links]),
  };
  for (const table of ['facts', 'takes', 'links'] as const) if (moved[table].length) noteBelief({ kind: 'transferred', fromSlug: from.slug, table, ids: moved[table] });
  return moved;
}

/** Runs in the caller's transaction. Returns both rows' ids once the records have moved, or undefined when either page is missing. */
export async function carryPageRecords(tx: BrainEngine, sourceId: string, staleSlug: string, newSlug: string): Promise<{ from: number; to: number; publication: string | null } | undefined> {
  await tx.lockPageKeys([{ sourceId, slug: staleSlug }, { sourceId, slug: newSlug }]);
  const rows = await tx.executeRaw<{ slug: string; id: number | string }>(
    'SELECT slug, id FROM pages WHERE source_id = $1 AND slug = ANY($2::text[])', [sourceId, [staleSlug, newSlug]]);
  const from = Number(rows.find(r => r.slug === staleSlug)?.id), to = Number(rows.find(r => r.slug === newSlug)?.id);
  if (!from || !to || from === to) return;
  const pages = [{ id: from, slug: staleSlug }, { id: to, slug: newSlug }] as const;
  // A write whose own batch records both pages reports what moved; two records of one move would contradict each other.
  if (beliefBatchCovers(sourceId, [staleSlug, newSlug])) {
    await movePageRecords(tx, sourceId, ...pages);
    return { from, to, publication: null };
  }
  const publication = await recordFallbackRename(tx, { sourceId, staleSlug, newSlug, fromPageId: from, toPageId: to }, () => moves(tx, sourceId, ...pages));
  return { from, to, publication };
}
