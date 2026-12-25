/**
 * An ordered purge that finds a page already erased by the nightly cleanup. The cleanup always keeps its copy
 * (kept-pages.ts) and notes in it what an ordered purge of the page would also have cleaned. The order then drops the
 * copy and cleans that up, but only once it is known to have been about to take exactly that deleted page.
 */
import { loadConfig } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { declareWriteSource } from '../engine-sql/facts-purge.ts';
import { DERIVATION_EDGE_LIMIT, derivedRowsFrom, hideDerivedRows, type DerivationRef } from '../facts/derivation-inputs.ts';
import type { WriteRequest } from './model.ts';
import { redactKeptClaims } from './kept-claims.ts';
import { closeKeptDerived, dropKeptPages } from './kept-pages.ts';
import { declarePersistenceProtocol } from './protocol.ts';

type Sql = Pick<BrainEngine, 'executeRaw'>;
interface Walked { id: number; inputs: readonly DerivationRef[]; derived: readonly DerivationRef[] }

/**
 * Call it before the derived facts of the copied pages are scrubbed; the result notes, once the scrub has said which
 * claims it withdrew, what each page took with it. A withdrawn claim names the page it was filed on, by id too in case it's renamed, so it goes with that page.
 */
export async function noteErased(tx: Sql, sourceId: string, pages: readonly Walked[]): Promise<(withdrawn: readonly string[]) => Promise<void>> {
  const facts = [...new Set(pages.flatMap(page => page.derived.filter(row => row.table === 'facts').map(row => Number(row.id))))];
  const stated = new Map((facts.length ? await tx.executeRaw<{ id: number; fact: string; page: string | null; page_id: number | null }>(`SELECT f.id, f.fact, n.page, p.id AS page_id FROM facts f CROSS JOIN LATERAL (SELECT COALESCE(f.source_markdown_slug, f.entity_slug) AS page) n
      LEFT JOIN pages p ON p.source_id = f.source_id AND p.slug = n.page WHERE f.id = ANY($1::int[]) AND f.source_id = $2`, [facts, sourceId]) : [])
    .map(row => [Number(row.id), row]));
  return async withdrawn => {
    const claims = new Set(withdrawn), rows: unknown[] = [];
    for (const page of pages) {
      rows.push({ page: page.id, tbl: 'erased_refs', data: { refs: [...page.inputs, ...page.derived].map(ref => `${ref.table}:${ref.id}`) } });
      for (const row of page.derived) {
        const fact = row.table === 'facts' ? stated.get(Number(row.id)) : undefined;
        if (fact && claims.has(fact.fact)) rows.push({ page: page.id, tbl: 'erased_claims', data: { claim: fact.fact, page: fact.page_id, named: { page: fact.page && `${sourceId}/${fact.page}` } } });
      }
    }
    if (rows.length) await tx.executeRaw(`INSERT INTO kept_page_rows (kept_id, tbl, data) SELECT k.id, r.tbl, r.data FROM jsonb_to_recordset($1::text::jsonb) AS r(page bigint, tbl text, data jsonb)
      JOIN LATERAL (SELECT max(id) AS id FROM kept_pages WHERE page_id = r.page AND restored_at IS NULL) k ON k.id IS NOT NULL`, [JSON.stringify(rows)]);
  };
}

/** `hideFor`: the request of a purge that also hides every live page made from its page (page-purge.ts). The cleanup leaves the pages that stand on their own open. */
async function settle(tx: BrainEngine, sourceId: string, kept: ReadonlyArray<{ id: number; slug: string; page_id: number }>, hideFor?: string): Promise<string[]> {
  if (!kept.length) return [];
  const rows = await tx.executeRaw<{ tbl: string; data: { refs?: string[]; claim?: string } }>(`SELECT tbl, data FROM kept_page_rows WHERE kept_id = ANY($1::bigint[]) AND tbl IN ('erased_refs', 'erased_claims')`, [kept.map(copy => Number(copy.id))]);
  const refs: DerivationRef[] = rows.flatMap(row => row.data.refs ?? []).map(ref => { const at = ref.indexOf(':'); return { table: ref.slice(0, at), id: ref.slice(at + 1) }; });
  if (hideFor) {
    const { rows: derived } = await derivedRowsFrom(tx, refs, { limit: DERIVATION_EDGE_LIMIT });
    await declarePersistenceProtocol(tx);
    await declareWriteSource((sql, params) => tx.executeRaw(sql, params), sourceId);
    await hideDerivedRows(tx, derived, { sourceId, requestId: hideFor, reason: 'explicit page purge' });
    refs.push(...derived);
  }
  await closeKeptDerived(tx, refs);
  await redactKeptClaims(tx, sourceId, rows.flatMap(row => row.data.claim ?? []));
  // Each matched copy takes only older ones of its page or name along, and those whose text the page had last. A page written at the name since, live or copied, isn't part of the order.
  const matched = `unnest($2::text[], $3::bigint[], $4::bigint[]) AS m(slug, page_id, id)`, params = [sourceId, kept.map(copy => copy.slug), kept.map(copy => Number(copy.page_id)), kept.map(copy => Number(copy.id))];
  const older = await tx.executeRaw<{ id: number }>(`SELECT DISTINCT k.id FROM kept_pages k JOIN ${matched} ON k.id <= m.id AND (k.slug = m.slug OR k.page_id = m.page_id) OR k.id IN (SELECT n.kept_id FROM kept_page_rows n WHERE n.tbl = 'now_at' AND (n.data->>'page')::bigint = m.page_id) WHERE k.source_id = $1`, params);
  const names = await tx.executeRaw<{ slug: string }>(`SELECT m.slug FROM ${matched} WHERE NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = $1 AND p.slug = m.slug)
    AND NOT EXISTS (SELECT 1 FROM kept_pages k WHERE k.source_id = $1 AND k.slug = m.slug AND k.id > m.id)`, params);
  return (await dropKeptPages(tx, sourceId, { ids: older.map(copy => Number(copy.id)), rowsOf: { slugs: names.map(name => name.slug), pageIds: kept.map(copy => Number(copy.page_id)) } })).blobs;
}

/** The stored files only those copies still needed. Call it after the transaction that dropped them. */
export async function deleteSettledFiles(engine: BrainEngine, blobs: readonly string[]): Promise<void> {
  if (!blobs.length) return;
  const { deleteStoredFiles } = await import('./page-purge.ts');
  const left = await deleteStoredFiles({ engine, config: loadConfig() ?? { engine: engine.kind } }, [...blobs]);
  if (left.length) console.error(`[gbrain] Not deleted from storage: ${left.join(', ')}`);
}

const GONE = 'k.restored_at IS NULL AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.id = k.page_id)';

/** An ordered purge's request that ends because its page is gone: it named the page and revision that was erased and copied. Returns stored files to delete. */
export async function settleOrderedRequest(tx: BrainEngine, row: WriteRequest, code: string): Promise<string[]> {
  const intent = row.intent as { purge?: unknown; retention?: unknown; by_order?: unknown; expected_revision?: unknown } | null;
  if (row.operation !== 'delete_page' || row.page_id === null || intent?.purge !== true || (intent.retention === true && intent.by_order !== true) || row.authority.remote !== false
    || typeof intent.expected_revision !== 'string' || !['page_not_found', 'revision_conflict', 'page_identity_changed'].includes(code)
    || !(await tx.executeRaw<{ there: boolean }>("SELECT to_regclass('kept_pages') IS NOT NULL AS there"))[0]?.there) return [];
  return settle(tx, row.source_id, await tx.executeRaw(`SELECT k.id, k.slug, k.page_id FROM kept_pages k WHERE k.source_id = $1 AND k.slug = $2 AND k.page_id = $4 AND ${GONE}
    AND EXISTS (SELECT 1 FROM kept_page_rows r WHERE r.kept_id = k.id AND r.tbl = 'pages' AND r.data->>'knowledge_revision' = $3) FOR UPDATE`, [row.source_id, row.slug, intent.expected_revision, row.page_id]), intent.retention === true ? undefined : row.id);
}

/** After a bulk ordered purge: the copies of those of the pages it chose that a cleanup erased first, by name and by the delete it saw. */
export async function settleChosenPages(engine: BrainEngine, chosen: ReadonlyArray<{ source_id: string; slug: string; deleted_us?: string }>): Promise<void> {
  for (const sourceId of new Set(chosen.map(page => page.source_id))) {
    const mine = chosen.filter(page => page.source_id === sourceId && page.deleted_us);
    await deleteSettledFiles(engine, await engine.transaction(async tx => settle(tx, sourceId, await tx.executeRaw(`SELECT k.id, k.slug, k.page_id FROM kept_pages k JOIN unnest($2::text[], $3::text[]) AS d(slug, us) ON k.slug = d.slug
      AND floor(extract(epoch FROM k.deleted_at)*1000000)::bigint::text = d.us WHERE k.source_id = $1 AND ${GONE} FOR UPDATE OF k`, [sourceId, mine.map(page => page.slug), mine.map(page => page.deleted_us!)]))));
  }
}
