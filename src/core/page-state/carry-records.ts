/**
 * A page whose text now stands on another page row, because its file was renamed onto a live name or because its mail thread,
 * event or contact got a new name: everything else the old row holds (facts, tags, dated entries, links, takes) goes to the
 * new one, and the old name leads to the new page (engine-sql/page-move.ts says what happens to each table).
 */
import { recordFallbackRename } from '../belief/identity.ts';
import { beliefBatchCovers, noteBelief } from '../belief/ledger.ts';
import type { BrainEngine } from '../engine.ts';
import { renewSlugAlias } from '../engine-sql/links-fence-targets.ts';
import { carryContextFacts } from '../persistence/context-facts.ts';
import { movePageIdReferences, moveSlugBindings, recordRenameAlias } from './rename-alias.ts';

/** Runs in the caller's transaction. Returns both rows' ids once the records have moved, or undefined when either page is missing. */
export async function carryPageRecords(tx: BrainEngine, sourceId: string, staleSlug: string, newSlug: string): Promise<{ from: number; to: number; publication: string | null } | undefined> {
  await tx.lockPageKeys([{ sourceId, slug: staleSlug }, { sourceId, slug: newSlug }]);
  const rows = await tx.executeRaw<{ slug: string; id: number | string }>(
    'SELECT slug, id FROM pages WHERE source_id = $1 AND slug = ANY($2::text[])', [sourceId, [staleSlug, newSlug]]);
  const from = Number(rows.find(r => r.slug === staleSlug)?.id), to = Number(rows.find(r => r.slug === newSlug)?.id);
  if (!from || !to || from === to) return;
  const moves = async () => {
    await carryContextFacts(tx, sourceId, staleSlug, newSlug);
    await renewSlugAlias(tx, sourceId, staleSlug);
    await recordRenameAlias(tx, sourceId, staleSlug, newSlug);
    await moveSlugBindings(tx, sourceId, staleSlug, newSlug);
    await movePageIdReferences(tx, from, to);
  };
  // A write whose own batch records both pages reports what moved; two records of one move would contradict each other.
  if (beliefBatchCovers(sourceId, [staleSlug, newSlug])) {
    const held = {
      facts: await tx.executeRaw<{ id: number | string }>('SELECT id FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND expired_at IS NULL', [sourceId, staleSlug]),
      takes: await tx.executeRaw<{ id: number | string }>('SELECT id FROM takes WHERE page_id = $1', [from]),
      links: await tx.executeRaw<{ id: number | string }>('SELECT id FROM links WHERE from_page_id = $1', [from]),
    };
    await moves();
    const now = {
      facts: await tx.executeRaw<{ id: number | string }>('SELECT id FROM facts WHERE id = ANY($1::bigint[]) AND source_markdown_slug = $2 AND expired_at IS NULL', [held.facts.map(r => Number(r.id)), newSlug]),
      takes: await tx.executeRaw<{ id: number | string }>('SELECT id FROM takes WHERE id = ANY($1::bigint[]) AND page_id = $2', [held.takes.map(r => Number(r.id)), to]),
      links: await tx.executeRaw<{ id: number | string }>('SELECT id FROM links WHERE id = ANY($1::bigint[]) AND from_page_id = $2', [held.links.map(r => Number(r.id)), to]),
    };
    for (const table of ['facts', 'takes', 'links'] as const) if (now[table].length) noteBelief({ kind: 'transferred', fromSlug: staleSlug, table, ids: now[table].map(r => Number(r.id)) });
    return { from, to, publication: null };
  }
  const publication = await recordFallbackRename(tx, { sourceId, staleSlug, newSlug, fromPageId: from, toPageId: to }, moves);
  return { from, to, publication };
}
