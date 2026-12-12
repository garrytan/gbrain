import {privatePagesFilterFragment,withoutCallerAccess} from '../search/private-visibility.ts';
import type { PageReadPolicy } from '../types.ts';
import { pageReadFilter } from '../search/read-policy-sql.ts';
import { chunkGenerationFilter } from '../search/safe-chunks.ts';
import { bindParam } from '../sql-binds.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
export async function listLiveSlugSourceIds(raw: EngineRawRead, slug: string): Promise<string[]> {
  const rows = await raw<{ source_id: string }>(
    'SELECT source_id FROM pages WHERE slug = $1 AND deleted_at IS NULL ORDER BY source_id COLLATE "C"', [slug]);
  return rows.map(r => r.source_id);
}

export interface PageSourceIdRow { id: number; source_id: string }

export async function resolveChainAnchorRows(raw: EngineRawRead, slug: string, policy: PageReadPolicy): Promise<PageSourceIdRow[]> {
  const params: unknown[] = [];
  const slugBind = bindParam(params, slug);
  const filter = pageReadFilter('p', policy, params, true);
  return raw<PageSourceIdRow>(
    `SELECT p.id, p.source_id FROM pages p WHERE p.slug = ${slugBind} AND ${filter} ORDER BY p.source_id COLLATE "C"`, params);
}

/** One readable live copy of a slug as `explain_target` probes it, with its served chunks and vectors. */
export interface TargetProbeSqlRow { source_id: string; chunks: number; embedded: number; current: boolean; chunker_version: number | null }

/** Every readable live copy of `slug` under the caller's policy, in database source order. */
export async function probeTargetRows(raw: EngineRawRead, slug: string, policy: PageReadPolicy, chunkManifest = true): Promise<TargetProbeSqlRow[]> {
  const params: unknown[] = [];
  const slugBind = bindParam(params, slug);
  const filter = pageReadFilter('p', policy, params, true);
  const rows = await raw<TargetProbeSqlRow>(
    `SELECT p.source_id,
       (SELECT COUNT(*)::int FROM content_chunks cc WHERE cc.page_id = p.id AND ${chunkGenerationFilter('p', 'cc', chunkManifest)}) AS chunks,
       (SELECT COUNT(*)::int FROM content_chunks cc WHERE cc.page_id = p.id AND cc.embedding IS NOT NULL AND ${chunkGenerationFilter('p', 'cc', chunkManifest)}) AS embedded,
       ((p.text_projection_revision = p.knowledge_revision) IS TRUE) AS current,
       p.chunker_version
     FROM pages p WHERE p.slug = ${slugBind} AND ${filter} ORDER BY p.source_id`, params);
  return rows.map(row => ({ ...row, chunks: Number(row.chunks), embedded: Number(row.embedded), current: row.current === true,
    chunker_version: row.chunker_version == null ? null : Number(row.chunker_version) }));
}

export interface ChatCensusRow { source_id: string; chat_pages: number | string; channels: number | string }

export async function readChatCensusRows(raw: EngineRawRead, sourceIds: readonly string[], chatTypes: readonly string[], dmTypes: readonly string[], hidePrivate: boolean): Promise<ChatCensusRow[]> {
  const params: unknown[] = [];
  const chat = bindParam(params, [...chatTypes]);
  const sources = bindParam(params, [...sourceIds]);
  const dm = bindParam(params, [...dmTypes]);
  const rows = await raw<ChatCensusRow>(
    `SELECT p.source_id, count(*) AS chat_pages,
            count(DISTINCT CASE WHEN p.type = ANY(${dm}::text[]) THEN 'dm:' || p.slug
              ELSE COALESCE(NULLIF(p.frontmatter->>'channel', ''), NULLIF(p.frontmatter->>'chat', ''), NULLIF(p.frontmatter->>'conversation', ''),
                lower(substring(p.title from '^#([A-Za-z0-9._-]+)')), '') END) AS channels
       FROM pages p
      WHERE p.deleted_at IS NULL AND p.type = ANY(${chat}::text[]) AND p.source_id = ANY(${sources}::text[])
        ${hidePrivate ? `AND ${withoutCallerAccess(() => privatePagesFilterFragment('p'))}` : ''}
      GROUP BY p.source_id ORDER BY p.source_id COLLATE "C"`,
    params,
  );
  return rows.map(row => ({ ...row, chat_pages: Number(row.chat_pages), channels: Number(row.channels) }));
}

/** Up to two distinct live pages in another source that carry `aliasNorm` as a page alias (google/counterparty.ts emailAliasElsewhere). */
export async function listEmailAliasPages(raw: EngineRawRead, aliasNorm: string, sourceId: string): Promise<Array<{ slug: string; source_id: string }>> {
  return raw<{ slug: string; source_id: string }>(
    `SELECT DISTINCT pa.slug, pa.source_id
         FROM page_aliases pa
         JOIN pages p ON p.slug = pa.slug AND p.source_id = pa.source_id AND p.deleted_at IS NULL
        WHERE pa.alias_norm = $1 AND pa.source_id <> $2
        LIMIT 2`,
    [aliasNorm, sourceId],
  );
}
