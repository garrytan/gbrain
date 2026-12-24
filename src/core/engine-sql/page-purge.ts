/**
 * The reads and fact-tombstone write of a page purge (persistence/page-purge.ts): a page's claims (the facts filed on it
 * or extracted from it, its takes), the belief streams of its links, the queued purges behind one, its stored body and
 * saved versions, what a hard delete cascades and the claims its tombstones mirror.
 *
 * A page's facts are `PAGE_FACTS`: those filed on it (`source_markdown_slug` is its slug) and those extracted from it
 * and filed on none (#8859, `extractedFromPageSql`). The outcome markers of the extraction checkpoints are never claims
 * (`outcomeMarkerSql`). Statements keep the caller's own hand-numbered placeholders (`P`). A Rust brain answers the same
 * rows from its records (src/core/rust-engine/store-members/page-purge.ts); where a statement has no order of its own
 * (`DISTINCT`, `UNION`), the function sorts so every engine lists the same order.
 */
import type { BrainEngine } from '../engine.ts';
import { outcomeMarkerSql } from '../facts/audit-sources.ts';
import { extractedFromPageSql } from '../facts/gone-page-facts.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

type RawSql = Pick<BrainEngine, 'executeRaw'>;

/** Hand-numbered placeholders spliced next to the vetted predicate builders, so the text keeps the caller's own `$N`. */
const P = { p1: '$1', p2: '$2', p3: '$3', p4: '$4' } as const;

export const PAGE_FACTS = `(source_markdown_slug=${P.p2} OR ${extractedFromPageSql('facts', P.p2)})`;
function pageFactsSql(): string { return PAGE_FACTS; }

export interface PurgeClaimFactRow { id: number; fact: string; source: string | null }

export interface PurgeClaimTakeRow { id: number; claim: string }

export interface QueuedPagePurgeRow { id: string; slug: string; page_id: number | null }

export interface PurgePageBodyRow { content_hash: string | null; body_generation: number }

export interface PageMirrorFactRow { fact_hash: string; marks: string; visibility: string; subject: string }

export interface PageCascadeCounts { chunks: number; versions: number; takes: number; timeline: number }

export type PageVersionPurgeRow = Record<string, unknown>;

export const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export async function listPurgeClaimFacts(engine: RawSql, sourceId: string, slug: string): Promise<PurgeClaimFactRow[]> {
  const { text } = renderFragment(sqlFragment`SELECT id,fact,source FROM facts WHERE source_id=${trustedSql(P.p1)} AND ${trustedSql(pageFactsSql())} ORDER BY id LIMIT 1000`);
  const rows = await engine.executeRaw<{ id: number; fact: string; source: string | null }>(text, [sourceId, slug]);
  return rows.map(r => ({ id: Number(r.id), fact: r.fact, source: r.source ?? null }));
}

export async function listPurgeClaimTakes(engine: RawSql, pageId: number): Promise<PurgeClaimTakeRow[]> {
  const rows = await engine.executeRaw<{ id: number; claim: string }>('SELECT id,claim FROM takes WHERE page_id=$1 ORDER BY id LIMIT 1000', [pageId]);
  return rows.map(r => ({ id: Number(r.id), claim: r.claim }));
}

export async function listPurgeSegmentClaims(engine: RawSql, sourceId: string, slug: string, pageId: number): Promise<string[]> {
  const { text } = renderFragment(sqlFragment`SELECT fact AS c FROM facts WHERE source_id=${trustedSql(P.p1)} AND ${trustedSql(pageFactsSql())} AND NOT ${trustedSql(outcomeMarkerSql('facts'))} UNION SELECT claim FROM takes WHERE page_id=${trustedSql(P.p3)}`);
  const rows = await engine.executeRaw<{ c: string }>(text, [sourceId, slug, pageId]);
  return [...new Set(rows.map(r => r.c))].sort(byText);
}

export async function listQueuedPagePurges(engine: RawSql, sourceId: string, afterSequence: string, limit: number): Promise<QueuedPagePurgeRow[]> {
  const rows = await engine.executeRaw<{ id: string; slug: string; page_id: number | null }>(`SELECT r.id::text AS id, r.slug, p.id AS page_id FROM persistence_requests r
    LEFT JOIN pages p ON p.source_id=r.source_id AND p.slug=r.slug
    WHERE r.state='queued' AND r.source_id=$1 AND r.sequence>$2::bigint AND r.operation='delete_page' AND r.intent->>'purge'='true' ORDER BY r.sequence LIMIT $3`,
  [sourceId, afterSequence, limit]);
  return rows.map(r => ({ id: r.id, slug: r.slug, page_id: r.page_id == null ? null : Number(r.page_id) }));
}

export async function listPageLinkStreams(engine: RawSql, sourceId: string, pageId: number): Promise<string[]> {
  const rows = await engine.executeRaw<{ slug: string }>(`SELECT DISTINCT COALESCE(o.slug, f.slug) AS slug FROM links l JOIN pages f ON f.id = l.from_page_id
    LEFT JOIN pages o ON o.id = l.origin_page_id WHERE (l.to_page_id = $2 OR l.from_page_id = $2) AND COALESCE(o.source_id, f.source_id) = $1`, [sourceId, pageId]);
  return rows.map(r => r.slug).sort(byText);
}

export async function deletePurgedPageFacts(engine: RawSql, sourceId: string, slug: string): Promise<number> {
  const { text } = renderFragment(sqlFragment`DELETE FROM facts WHERE source_id=${trustedSql(P.p1)} AND ${trustedSql(pageFactsSql())} RETURNING 1`);
  return (await engine.executeRaw(text, [sourceId, slug])).length;
}

export async function insertPageFactPurges(engine: RawSql, sourceId: string, slug: string, requestId: string, actor: string): Promise<void> {
  const { text } = renderFragment(sqlFragment`INSERT INTO fact_purges(source_id,visibility,subject,fact_hash,marks,request_id,actor,reason)
    SELECT DISTINCT source_id,visibility,COALESCE(entity_slug,'*'),gbrain_fact_fingerprint(fact),gbrain_fact_marks(fact),${trustedSql(P.p3)}::uuid,${trustedSql(P.p4)},'page purge'
    FROM facts WHERE source_id=${trustedSql(P.p1)} AND ${trustedSql(pageFactsSql())} AND NOT ${trustedSql(outcomeMarkerSql('facts'))} ON CONFLICT DO NOTHING`);
  await engine.executeRaw(text, [sourceId, slug, requestId, actor]);
}

export async function listPageVersionBodiesForPurge(engine: RawSql, pageId: number): Promise<PageVersionPurgeRow[]> {
  return engine.executeRaw<PageVersionPurgeRow>(`SELECT title,type,compiled_truth,timeline,frontmatter,tags,body_storage,body_generation,content_hash
    FROM page_versions WHERE page_id=$1 ORDER BY id DESC LIMIT 1000`, [pageId]);
}

export async function readPurgePageBody(engine: RawSql, pageId: number): Promise<PurgePageBodyRow | null> {
  const [row] = await engine.executeRaw<{ content_hash: string | null; body_generation: number | string }>('SELECT content_hash,body_generation FROM pages WHERE id=$1', [pageId]);
  return row ? { content_hash: row.content_hash ?? null, body_generation: Number(row.body_generation) } : null;
}

export async function listPageMirrorFacts(engine: RawSql, sourceId: string, slug: string): Promise<PageMirrorFactRow[]> {
  const { text } = renderFragment(sqlFragment`SELECT DISTINCT gbrain_fact_fingerprint(fact) AS fact_hash, gbrain_fact_marks(fact) AS marks,
    visibility, COALESCE(entity_slug,'*') AS subject FROM facts WHERE source_id=${trustedSql(P.p1)} AND ${trustedSql(pageFactsSql())} AND NOT ${trustedSql(outcomeMarkerSql('facts'))}`);
  const rows = await engine.executeRaw<PageMirrorFactRow>(text, [sourceId, slug]);
  return rows.map(r => ({ fact_hash: r.fact_hash, marks: r.marks, visibility: r.visibility, subject: r.subject }))
    .sort((a, b) => byText(a.fact_hash, b.fact_hash) || byText(a.marks, b.marks) || byText(a.visibility, b.visibility) || byText(a.subject, b.subject));
}

export async function listPageMirrorTakeHashes(engine: RawSql, pageId: number): Promise<string[]> {
  const rows = await engine.executeRaw<{ claim_hash: string }>('SELECT DISTINCT gbrain_fact_fingerprint(claim) AS claim_hash FROM takes WHERE page_id=$1', [pageId]);
  return rows.map(r => r.claim_hash).sort(byText);
}

export async function countPageCascadeRows(engine: RawSql, pageId: number): Promise<PageCascadeCounts> {
  // chunk-visibility-ok: counts every stored chunk row of the page, staged and retired included: the hard delete cascades them all
  const [row] = await engine.executeRaw<PageCascadeCounts>(`SELECT
    (SELECT count(*)::int FROM content_chunks WHERE page_id=$1) AS chunks, (SELECT count(*)::int FROM page_versions WHERE page_id=$1) AS versions,
    (SELECT count(*)::int FROM takes WHERE page_id=$1) AS takes, (SELECT count(*)::int FROM timeline_entries WHERE page_id=$1) AS timeline`, [pageId]);
  return { chunks: Number(row?.chunks ?? 0), versions: Number(row?.versions ?? 0), takes: Number(row?.takes ?? 0), timeline: Number(row?.timeline ?? 0) };
}

export async function listPageVersionSourcePaths(engine: RawSql, pageId: number): Promise<string[]> {
  const rows = await engine.executeRaw<{ source_path: string | null }>('SELECT DISTINCT source_path FROM page_versions WHERE page_id=$1 AND source_path IS NOT NULL LIMIT 64', [pageId]);
  return rows.map(r => r.source_path).filter((p): p is string => !!p).sort(byText);
}
