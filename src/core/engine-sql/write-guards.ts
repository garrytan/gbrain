/**
 * Page write guards: the statements a page write runs to check and record a page's origin, stamp its ingest
 * provenance, seal an import's closing chunker version, read the page body a valid-time advisory compares and probe
 * segment storage. One SQL implementation for both engines. The statement text is what persistence/origin-guard.ts,
 * persistence/page-prepare.ts, page-state/projections.ts, persistence/valid-time-advisory.ts and
 * persistence/journal.ts sent through `executeRaw`; the origin bind and the import seal are composed fragments, so
 * their placeholders are numbered in order (test/fixtures/fold-hook-noop-6712.json pins every statement). The
 * decisions (which page, which spellings, whether a holder is the same file) stay in those callers; these functions
 * only read and write rows.
 */
import { pageSearchVectorSql } from '../fts-language.ts';
import type { SqlExecutor } from './executor.ts';
import { sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import type { LegacyUnscopedRead } from './brands.ts';
import type { PageKind } from '../types.ts';
import type { BrainEngine } from '../engine.ts';

/** The page an origin check is about: its id, slug, recorded origin and tombstone time (null while live). */
export interface PageOriginRow { id: number; slug: string; source_path: string | null; deleted_at: Date | string | null }

/** Which page: by id within the source when `pageId` is given, else by slug. */
export interface PageOriginTarget { sourceId: string; pageId?: number | null; slug?: string | null }

/** The page `target` names (live or a tombstone), or null when there is none or neither `pageId` nor `slug` is given. */
export async function readPageOrigin(exec: LegacyUnscopedRead, target: PageOriginTarget): Promise<PageOriginRow | null> {
  const [row] = target.pageId != null
    ? await exec.executeRaw<PageOriginRow>('SELECT id, slug, source_path, deleted_at FROM pages WHERE id=$1 AND source_id=$2', [target.pageId, target.sourceId])
    : target.slug ? await exec.executeRaw<PageOriginRow>('SELECT id, slug, source_path, deleted_at FROM pages WHERE source_id=$1 AND slug=$2', [target.sourceId, target.slug]) : [];
  return row ?? null;
}

/** The closing seal of a coordinated import (page-state/projections.ts `sealImportedPage`). */
export interface ImportedPageSeal { sourceId: string; revision: string | null; timelineText: string; chunkerVersion: number }

/**
 * Stamps `chunker_version` on page `slug` whatever its revision and, when its `knowledge_revision` is
 * `seal.revision`, seals its text projection at it and rebuilds its `search_vector` from its title and
 * `seal.timelineText` (already sanitized). Returns the page's id, or null when the page does not exist.
 */
export async function sealImportedPage(exec: SqlExecutor, slug: string, seal: ImportedPageSeal): Promise<{ id: number } | null> {
  const [row] = (await exec.run<{ id: number }>(sealImportedPageStatement(slug, seal))).rows;
  return row ? { id: Number(row.id) } : null;
}

/** The one statement `sealImportedPage` sends. The shadow write sampler reads its text to name the table it writes (src/shadow/write-capture.ts). */
export function sealImportedPageStatement(slug: string, seal: ImportedPageSeal): SqlFragment {
  // The timeline text is bound once (v.seal_input) so the shared vector expression splices as constant text.
  return sqlFragment`UPDATE pages SET chunker_version=${seal.chunkerVersion},
    text_projection_revision=CASE WHEN knowledge_revision=${seal.revision}::uuid THEN knowledge_revision ELSE text_projection_revision END,
    search_vector=CASE WHEN knowledge_revision=${seal.revision}::uuid THEN ${trustedSql(pageSearchVectorSql('title', 'v.seal_input'))} ELSE search_vector END
    FROM (SELECT ${seal.timelineText}::text AS seal_input) v
    WHERE pages.source_id=${seal.sourceId} AND pages.slug=${slug} RETURNING pages.id`;
}

/** The page row columns a text projection is keyed on (page-state/projections.ts indexingContext). */
export interface PageIndexingState { chunker_version: number | null; corpus_generation: string | null; page_kind: PageKind }

/**
 * `readPageIndexingState`: page `pageId`'s stored chunker version, corpus generation and page kind, live or a tombstone,
 * or null when no page has that id. The two statements page-state/projections.ts sent, in the same order.
 */
export async function readPageIndexingState(exec: LegacyUnscopedRead, pageId: number): Promise<PageIndexingState | null> {
  const [projection] = await exec.executeRaw<{ chunker_version: number | null; corpus_generation: string | null }>(
    'SELECT chunker_version,corpus_generation FROM pages WHERE id=$1', [pageId]);
  const [kind] = await exec.executeRaw<{ page_kind: PageKind }>('SELECT page_kind FROM pages WHERE id=$1', [pageId]);
  if (!kind) return null;
  return { chunker_version: projection?.chunker_version ?? null, corpus_generation: projection?.corpus_generation ?? null, page_kind: kind.page_kind };
}

/** Whether the brain holds any segment storage: a body staging or a segment text. The vacuum skips its sweep without either. */
export async function hasSegmentStorage(exec: LegacyUnscopedRead): Promise<boolean> {
  const [row] = await exec.executeRaw<{ present: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM page_body_stagings) OR EXISTS (SELECT 1 FROM page_segment_texts) AS present');
  return row?.present === true;
}

export interface RevivalPageRow { id: number; source_id: string }

const REVIVAL_PAGES_SQL = 'SELECT id, source_id FROM pages WHERE slug=$1 AND deleted_at IS NOT NULL AND ($2::text IS NULL OR source_id=$2) ORDER BY source_id COLLATE "C"';

export async function listRevivalPages(exec: LegacyUnscopedRead, slug: string, sourceId: string | null): Promise<RevivalPageRow[]> {
  return exec.executeRaw<RevivalPageRow>(REVIVAL_PAGES_SQL, [slug, sourceId]);
}

export interface InlinePageRegionsRow { compiled_truth: string | null; timeline: string | null }

export async function readInlinePageRegions(exec: LegacyUnscopedRead, pageId: number): Promise<InlinePageRegionsRow | null> {
  const [row] = await exec.executeRaw<InlinePageRegionsRow>('SELECT compiled_truth, timeline FROM pages WHERE id=$1', [pageId]);
  return row ?? null;
}

/** `pages.database_only_reason` of the page at (`sourceId`, `slug`), or null when it has none or no such page exists. */
export async function readPageDatabaseOnlyReason(exec: LegacyUnscopedRead, sourceId: string, slug: string): Promise<string | null> {
  const [row] = await exec.executeRaw<{ database_only_reason: string | null }>(
    'SELECT database_only_reason FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, slug]);
  return row?.database_only_reason ?? null;
}

/** The stored `trust_tier` of the page `slug` names in the source, live or a tombstone (trust/page-write.ts storedPageTier), or null without one. */
export async function readStoredPageTier(exec: LegacyUnscopedRead, sourceId: string, slug: string): Promise<string | null> {
  const [row] = await exec.executeRaw<{ trust_tier: string }>('SELECT trust_tier FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, slug]);
  return row ? row.trust_tier : null;
}

/** A live page that records one of the asked origin spellings. */
export interface OriginClaimRow { slug: string; source_path: string }

/** Live pages of source $1, other than page $3, whose origin is one of the spellings $2 (persistence/origin-guard.ts). */
export const ORIGIN_CLAIMS_SQL = 'SELECT slug, source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND source_path=ANY($2::text[]) AND id<>$3 ORDER BY slug';
/** The same on Windows, where an origin is compared lower-cased with forward slashes. */
export const ORIGIN_CLAIMS_WIN32_SQL = "SELECT slug, source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND lower(replace(source_path,chr(92),'/'))=ANY($2::text[]) AND id<>$3 ORDER BY slug";

/**
 * Takes the transaction-scoped origin lock of each of `opts.lockKeys` in the order given, then returns the live pages of
 * `sourceId` (other than `opts.excludePageId`) that record one of `spellings`, by slug. Whether a holder is the same file
 * is the caller's decision (persistence/origin-guard.ts `assertOriginUnclaimed`).
 */
export async function listOriginClaims(exec: Pick<BrainEngine, 'executeRaw'>, sourceId: string, spellings: readonly string[],
  opts: { lockKeys: readonly string[]; excludePageId?: number | null }): Promise<OriginClaimRow[]> {
  for (const key of opts.lockKeys) {
    await exec.executeRaw('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`gbrain:origin:${JSON.stringify([sourceId, key])}`]);
  }
  return exec.executeRaw<OriginClaimRow>(process.platform === 'win32' ? ORIGIN_CLAIMS_WIN32_SQL : ORIGIN_CLAIMS_SQL, [sourceId, [...spellings], opts.excludePageId ?? -1]);
}
