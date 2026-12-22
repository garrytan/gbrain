/**
 * "Did you mean an existing page?" — a question asked after a page is
 * created, never a merge.
 *
 * When a write creates a new page, a few indexed lexical checks look for an
 * existing page in the same source that is probably the same thing: the same
 * title or a declared alias, the same name in another directory, or a very
 * similar title in the same directory. Recurring chronological/template page
 * types (reports, conversations, transcripts, raw sources, meetings, daily/
 * weekly logs, and chat/mail streams) skip the weak `similar_title` tier so
 * sequential dated entries do not spam duplicate advisories, while stronger
 * structural tiers (`exact_title`, `alias`, `same_name_other_directory`) stay
 * active on every type and all four tiers stay active on durable entities. Up
 * to three candidates come back as slugs with the evidence that matched; the
 * writer decides. A similarity score alone cannot separate a rewording from a
 * related page, so nothing is merged and no threshold-based decision is made
 * here. Zero provider calls: the page's embedding does not exist yet at write
 * time.
 */
import type { BrainEngine } from './engine.ts';
import { edgeTrimSql } from './edge-whitespace.ts';
import { renderWriterReadPolicy, type WriterReadPolicy } from './engine-sql/remote-links.ts';
import { normalizeAlias } from './search/alias-normalize.ts';
import { callerAccessRecord, privatePagesFilterForCaller, remoteReadFloorSql, withCallerAccess } from './search/private-visibility.ts';

export type SimilarPageEvidence = 'exact_title' | 'alias' | 'same_name_other_directory' | 'similar_title';

export interface SimilarPageCandidate { slug: string; source_id: string; evidence: SimilarPageEvidence }

const STRUCTURAL_CHECKS = ['exact_title', 'alias', 'same_name_other_directory'] as const;
const CHECKS = [...STRUCTURAL_CHECKS, 'similar_title'] as const;
const TITLE_SIMILARITY_FLOOR = 0.55;
const MAX_CANDIDATES = 3;

/**
 * Canonical recurring chronological, log, stream, conversation, and raw-source
 * page types excluded from weak tier-4 (`similar_title`) matching. Stronger
 * structural tiers (`exact_title`, `alias`, `same_name_other_directory`) stay
 * active on these types; durable entity and knowledge types (`person`,
 * `company`, `project`, `topic`, `concept`, plain `note`, `deal`, `decision`,
 * etc.) keep all four tiers.
 */
export const RECURRING_SIMILAR_TITLE_EXCLUDED_TYPES: readonly string[] = Object.freeze([
  // Recurring reports, digests, and chronological logs
  'report', 'daily', 'weekly', 'meeting', 'calendar-event', 'event', 'diary',
  'journal', 'digest', 'social-digest', 'social-digest-daily', 'social-digest-monthly',
  'bet_resolution_log', 'extract_receipt', 'agent_action', 'extracted-facts',
  // Conversations, relay threads, transcripts, and comms/chat streams
  'relay-conversation', 'conversation', 'transcript',
  'email', 'email-thread', 'email-digest',
  'slack', 'slack-message', 'slack-thread', 'slack-dm-day',
  'imessage', 'imessage-daily',
  'chat', 'dm', 'sms', 'discord', 'telegram', 'whatsapp', 'signal', 'channel',
  'session', 'thread',
  // Raw periodic/imported source captures
  'source', 'sources/article', 'source/article',
]);

const RECURRING_SIMILAR_TITLE_EXCLUDED_SET: ReadonlySet<string> = new Set(RECURRING_SIMILAR_TITLE_EXCLUDED_TYPES);

const normalizeType = (value: unknown): string => (typeof value === 'string' ? value.trim().toLowerCase() : '');

/**
 * True when a page carries a recurring chronological/template type (or is a
 * canonical `gbrain report` / drift report `note` with `report_type`, or an
 * `unify-types` retyped `note` whose `legacy_type` is recurring).
 */
export function isRecurringSimilarTitlePage(page: { type?: string | null; frontmatter?: Record<string, unknown> | null }): boolean {
  const type = normalizeType(page.type);
  if (RECURRING_SIMILAR_TITLE_EXCLUDED_SET.has(type)) return true;
  if ((type === '' || type === 'note') && page.frontmatter) {
    if (typeof page.frontmatter.report_type === 'string' && page.frontmatter.report_type.trim() !== '') return true;
    const legacy = normalizeType(page.frontmatter.legacy_type);
    if (legacy !== '' && RECURRING_SIMILAR_TITLE_EXCLUDED_SET.has(legacy)) return true;
  }
  return false;
}

/**
 * Existing pages in `sourceId` that a newly created `slug` probably
 * duplicates. When `writerPolicy` is provided (remote persistence writes,
 * re-resolved live from stored `WriteAuthority`), `renderWriterReadPolicy`
 * enforces member access, folder rules, owner-only sources, `labelled_only`
 * isolation, and (when `excludePrivate` is true) privacy rules regardless of
 * async-local caller context. Without `writerPolicy`, `excludePrivate`
 * (fail-closed when omitted) uses the active caller record when present and
 * falls back to `remoteReadFloorSql` outside one. Returns null when
 * `slug` already existed (not a create) or when `put_page.similar_pages` is
 * not turned on (default off).
 */
export async function findSimilarPages(engine: Pick<BrainEngine, 'executeRaw'>, input: {
  sourceId: string;
  slug: string;
  title: string;
  excludePrivate?: boolean;
  writerPolicy?: WriterReadPolicy;
  pageType?: string | null;
  frontmatter?: Record<string, unknown> | null;
}): Promise<{ candidates: SimilarPageCandidate[]; checks_ran: readonly string[] } | null> {
  const title = input.title.trim();
  const basename = input.slug.slice(input.slug.lastIndexOf('/') + 1);
  const dir = input.slug.includes('/') ? input.slug.slice(0, input.slug.indexOf('/')) : '';
  const excludePrivate = input.excludePrivate !== false;
  const writerPrivacySql = input.writerPolicy
    ? withCallerAccess({ owner: input.writerPolicy.owner, restricted: true, liveFolderCoverage: true },
        () => renderWriterReadPolicy(input.writerPolicy!, 'p', excludePrivate))
    : null;
  const privacy = writerPrivacySql !== null
    ? ` AND ${writerPrivacySql}`
    : excludePrivate
      ? ` AND ${callerAccessRecord() !== null ? privatePagesFilterForCaller('p') : remoteReadFloorSql('p')}`
      : '';
  const suppressSimilarTitle = isRecurringSimilarTitlePage({ type: input.pageType, frontmatter: input.frontmatter });
  const checksRan = suppressSimilarTitle ? STRUCTURAL_CHECKS : CHECKS;
  const normPageType = `lower(${edgeTrimSql("COALESCE(p.type, '')")})`;
  const trimmedReportType = edgeTrimSql("p.frontmatter->>'report_type'");
  const normLegacyType = `lower(${edgeTrimSql("p.frontmatter->>'legacy_type'")})`;
  const similarTitleArm = suppressSimilarTitle
    ? ''
    : `
      UNION ALL
      SELECT p.slug, 'similar_title', 4, similarity(p.title, $3) FROM pages p
        WHERE p.source_id = $1 AND $3 <> '' AND p.title % $3 AND similarity(p.title, $3) >= ${TITLE_SIMILARITY_FLOOR}
          AND ($7 = '' OR starts_with(p.slug, $7 || '/')) AND p.slug <> $2 AND p.deleted_at IS NULL
          AND ${normPageType} <> ALL($8::text[])
          AND NOT (
            ${normPageType} IN ('', 'note')
            AND (
              (COALESCE(jsonb_typeof(p.frontmatter->'report_type') = 'string', false) AND NULLIF(${trimmedReportType}, '') IS NOT NULL)
              OR (COALESCE(jsonb_typeof(p.frontmatter->'legacy_type') = 'string', false) AND COALESCE(${normLegacyType} = ANY($8::text[]), false))
            )
          )${privacy}`;
  // ILIKE without wildcards is an exact case-insensitive match the title
  // trigram index (idx_pages_trgm) serves; % and _ in the title are escaped.
  const params: unknown[] = [
    input.sourceId,
    input.slug,
    title,
    normalizeAlias(title),
    basename,
    title.replace(/[\\%_]/g, ch => `\\${ch}`),
  ];
  if (!suppressSimilarTitle) params.push(dir, [...RECURRING_SIMILAR_TITLE_EXCLUDED_TYPES]);
  const rows = await engine.executeRaw<{ slug: string; evidence: SimilarPageEvidence }>(`
    WITH hits AS (
      SELECT NULL::text AS slug, 'page_exists' AS evidence, 0 AS tier, 0::real AS sim FROM pages p
        WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL
      UNION ALL
      SELECT NULL::text, 'disabled', 0, 0::real WHERE NOT EXISTS (SELECT 1 FROM config c
        WHERE c.key = 'put_page.similar_pages' AND lower(trim(c.value)) IN ('true', '1', 'yes', 'on'))
      UNION ALL
      SELECT p.slug, 'exact_title' AS evidence, 1 AS tier, 1.0::real AS sim FROM pages p
        WHERE p.source_id = $1 AND p.slug <> $2 AND p.deleted_at IS NULL AND $3 <> '' AND p.title ILIKE $6 ESCAPE '\\'${privacy}
      UNION ALL
      SELECT p.slug, 'alias', 2, 1.0::real FROM page_aliases a JOIN pages p ON p.source_id = a.source_id AND p.slug = a.slug
        WHERE a.source_id = $1 AND a.alias_norm = $4 AND $4 <> '' AND p.slug <> $2 AND p.deleted_at IS NULL${privacy}
      UNION ALL
      SELECT p.slug, 'same_name_other_directory', 3, 1.0::real FROM pages p
        WHERE p.source_id = $1 AND regexp_replace(p.slug, '^.*/', '') = $5 AND p.slug <> $2 AND p.deleted_at IS NULL${privacy}${similarTitleArm}
    )
    SELECT DISTINCT ON (slug) slug, evidence, tier, sim FROM hits ORDER BY slug, tier, sim DESC`,
  params);
  // The page already exists (a create raced another writer, or this is an update): not a create, no advisory.
  // The advisory runs only when `put_page.similar_pages` is true (default off, held-out verdict H5b); read in the same statement.
  if ((rows as Array<{ evidence: string }>).some(row => row.evidence === 'page_exists' || row.evidence === 'disabled')) return null;
  const ranked = (rows as Array<{ slug: string; evidence: SimilarPageEvidence; tier: number; sim: number }>)
    .sort((a, b) => a.tier - b.tier || b.sim - a.sim || a.slug.localeCompare(b.slug)).slice(0, MAX_CANDIDATES);
  return { candidates: ranked.map(row => ({ slug: row.slug, source_id: input.sourceId, evidence: row.evidence })), checks_ran: checksRan };
}
