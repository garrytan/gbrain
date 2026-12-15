/** Part 7b (7.1 conversation facts): each statement is the text and binds its master caller ran through `executeRaw`; only its home moved. */
import type { SqlExecutor } from './executor.ts';
import type { ClearedRelinkedFactRow, ClearedRelinkedFactsOpts, ConversationBatchRequestRow, ConversationRelinkPagesQuery, EntityHintPageRow, FactRelinkAttempt, HeldFactSlotRow, MergedAliasRow, PersistenceCounterRow,
  PurgeTombstoneClaims, PurgeTombstoneMatch, ReextractOutcomeRow, RelinkSourceRow, UnbackedConversationRow, UnlinkedConversationRow } from '../engine-members/part7b-71a.ts';
import type { ConversationPageEntry } from '../facts/conversation-publication.ts';
import { AUDIT_ROW_SOURCES, NON_EXTRACTABLE_AUDIT_SOURCE, TERMINAL_AUDIT_SOURCE } from '../facts/audit-sources.ts';
import { unbackedEntitySql } from '../facts/withdrawal-schema.ts';
import { retiredPageSql } from '../entities/resolve.ts';
import { folderRestrictedSql } from '../search/private-visibility.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';

const PAGE_FACTS = 'f.source LIKE \'cli:extract-conversation-facts%\'';
const WINDOW_KEY_SQL = `(f.source_window->>'occurrence_id') || ':' || (f.source_window->>'window_ordinal') || ':' || (f.source_window->>'window_text_sha')`;
const LIVE = 'f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())';
const ACTIVE = `f.entity_slug IS NULL AND ${LIVE} AND COALESCE(f.context, '') NOT LIKE '%speaker unknown%'`;
const UNBACKED = `${unbackedEntitySql('f')} AND ${LIVE}`;
const LINKABLE = `(f.attributed_to IS NULL OR f.attributed_to = 'user')`;
const RELINKED_DERIVED_ROW = `f.entity_slug IS NOT NULL AND (COALESCE(f.context, '') LIKE '%entity relinked from %'
  OR COALESCE(f.context, '') LIKE '%entity promoted from candidate %')
  AND COALESCE(f.context, '') NOT LIKE '%owner relinked from speaker_owner%'
  AND COALESCE(f.context, '') NOT LIKE '%owner entity moved%'`;
/** The conversation-memo.ts `conversationTriedSql` text (pinned equal by test/part7b-71a-master-sql-pin.test.ts). */
const TRIED = `EXISTS (SELECT 1 FROM fact_relink_attempts a WHERE a.source_id = f.source_id AND a.fact_id = f.id
  AND a.outcome = 'conversation_unresolved'
  AND NOT (a.reason IN ('no_mention', 'no_page', 'model_unavailable', 'model_unparseable', 'withdrawn', 'not_user_attributed', 'page_file_missing', 'page_too_large', 'unfenceable', 'fence_malformed', 'claim_unfenceable', 'visibility_conflict', 'fence_owned', 'budget_exhausted', 'revision_conflict') AND EXISTS (SELECT 1 FROM pages np WHERE np.source_id = f.source_id AND np.deleted_at IS NULL AND np.created_at > a.attempted_at))
  AND NOT EXISTS (SELECT 1 FROM pages cp JOIN links l ON l.from_page_id = cp.id
    WHERE cp.source_id = f.source_id AND cp.slug = f.source_markdown_slug AND l.link_source IN ('markdown', 'frontmatter', 'wikilink-resolved', 'manual') AND l.created_at > a.attempted_at)
  AND NOT EXISTS (SELECT 1 FROM pages cp JOIN links l ON l.origin_page_id = cp.id
    WHERE cp.source_id = f.source_id AND cp.slug = f.source_markdown_slug AND l.link_source = 'frontmatter' AND l.created_at > a.attempted_at))`;
const audits = (): string[] => [...AUDIT_ROW_SOURCES];
const rows = <R>(exec: SqlExecutor, text: string, params: unknown[]) => exec.executeRaw<R>(text, params);
const run = <R>(exec: SqlExecutor, fragment: SqlFragment) => { const { text, params } = renderFragment(fragment); return rows<R>(exec, text, params); };

export const readNewestConversationFactId = async (exec: SqlExecutor, sourceId: string, slug: string): Promise<number | string | null> =>
  (await rows<{ id: number | string | null }>(exec, `SELECT max(id) AS id FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND source LIKE 'cli:extract-conversation-facts%'`, [sourceId, slug]))[0]?.id ?? null;

export const findSpentConversationRequest = async (exec: SqlExecutor, principalKind: string, principalId: string, requestId: string, digest: string): Promise<{ request_id: string } | null> =>
  (await rows<{ request_id: string }>(exec, `SELECT request_id::text AS request_id FROM persistence_requests
      WHERE principal_kind=$1 AND principal_id=$2 AND request_id=$3::uuid AND (digest<>$4 OR (compacted AND state<>'committed'))`, [principalKind, principalId, requestId, digest]))[0] ?? null;

export const listConversationBatchRequests = (exec: SqlExecutor, principalKind: string, principalId: string, sourceId: string, anchorSlug: string): Promise<ConversationBatchRequestRow[]> =>
  rows(exec, `SELECT r.id::text AS id, r.request_id::text AS request_id, r.state, r.error_code,
            (SELECT jsonb_agg(jsonb_build_object('generation', p->>'generation', 'attempt', (p->>'attempt')::int)) FROM jsonb_array_elements(r.intent->'pages') p) AS members
       FROM persistence_requests r
      WHERE r.principal_kind=$1 AND r.principal_id=$2 AND r.source_id=$3 AND r.slug=$4 AND r.operation='submit_job'
        AND r.state<>'committed' AND NOT r.compacted
      ORDER BY r.sequence`, [principalKind, principalId, sourceId, anchorSlug]);

export const readStoredConversationEntry = async (exec: SqlExecutor, id: string, generation: string): Promise<ConversationPageEntry | null> =>
  (await rows<{ entry: ConversationPageEntry | null }>(exec, `SELECT p AS entry FROM persistence_requests r, jsonb_array_elements(r.intent->'pages') p
    WHERE r.id=$1::uuid AND NOT r.compacted AND p->>'generation'=$2 LIMIT 1`, [id, generation]))[0]?.entry ?? null;

export const readPrincipalCounters = async (exec: SqlExecutor, key: string): Promise<PersistenceCounterRow | null> =>
  (await rows<PersistenceCounterRow>(exec, 'SELECT outstanding_count, terminal_bytes, lifetime_ids FROM persistence_counters WHERE key=$1', [key]))[0] ?? null;

/** Master's text with the GST-5464 cron predicate (`cronExcludedPageSql('p', '$6', '$7')`) written out: its placeholders are out of order. */
const PAGES_TO_EXTRACT_SQL = `SELECT count(*)::int AS n FROM pages p
    WHERE p.source_id=$1 AND p.deleted_at IS NULL AND p.type=ANY($2::text[])
      AND (NOT $6::boolean OR NOT (
    p.frontmatter->'transcript_archive'->>'harness' = 'openclaw'
    AND (p.frontmatter->'transcript_archive'->>'cron_job' IS NOT NULL OR p.slug ~ '^conversations/openclaw/[0-9]{4}-[0-9]{2}-[0-9]{2}/cron-[^/]+-[0-9a-f]{8}(-p[0-9]+)?$')
    AND NOT (
      (trim(both '-' from regexp_replace(regexp_replace(lower(trim(coalesce(p.frontmatter->'transcript_archive'->>'cron_job', ''))), '[^a-z0-9._-]+', '-', 'g'), '-+', '-', 'g')) <> '' AND trim(both '-' from regexp_replace(regexp_replace(lower(trim(coalesce(p.frontmatter->'transcript_archive'->>'cron_job', ''))), '[^a-z0-9._-]+', '-', 'g'), '-+', '-', 'g')) = ANY($7::text[]))
      OR (p.frontmatter->'transcript_archive'->>'cron_job' IS NULL AND char_length(coalesce(lower((regexp_match(p.slug, '^conversations/openclaw/[0-9]{4}-[0-9]{2}-[0-9]{2}/cron-([^/]+?)-[0-9a-f]{8}(?:-p[0-9]+)?$'))[1]), '')) BETWEEN 1 AND 22 AND coalesce(lower((regexp_match(p.slug, '^conversations/openclaw/[0-9]{4}-[0-9]{2}-[0-9]{2}/cron-([^/]+?)-[0-9a-f]{8}(?:-p[0-9]+)?$'))[1]), '') = ANY($7::text[]))
    )
  ))
      AND ($3::boolean OR NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_id=p.source_id AND f.source_markdown_slug=p.slug
        AND f.source LIKE 'cli:extract-conversation-facts%' AND f.source IN ($4,$5) AND f.expired_at IS NULL))`;
export const countConversationPagesToExtract = async (exec: SqlExecutor, sourceId: string, pageTypes: string[], force: boolean, excludeCron = false, allowJobs: readonly string[] = []): Promise<number> =>
  Number((await rows<{ n: number | string }>(exec, PAGES_TO_EXTRACT_SQL, [sourceId, pageTypes, force, TERMINAL_AUDIT_SOURCE, NON_EXTRACTABLE_AUDIT_SOURCE, excludeCron, [...allowJobs]]))[0]?.n ?? 0);

export const listMergedEntityAliases = (exec: SqlExecutor, sourceId: string, slugs: string[]): Promise<MergedAliasRow[]> =>
  rows(exec, `SELECT a.alias_slug, a.canonical_slug FROM slug_aliases a
    WHERE a.source_id=$1 AND a.alias_slug=ANY($2::text[])
      AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=a.source_id AND p.slug=a.alias_slug AND p.deleted_at IS NULL)
      AND EXISTS (SELECT 1 FROM pages c WHERE c.source_id=a.source_id AND c.slug=a.canonical_slug AND c.deleted_at IS NULL)`, [sourceId, slugs]);

export const countActiveConversationFacts = async (exec: SqlExecutor, sourceId: string, slug: string): Promise<number> =>
  Number((await rows<{ n: number }>(exec, `SELECT count(*)::int AS n FROM facts f WHERE f.source_id=$1 AND f.source_markdown_slug=$2
    AND f.source LIKE 'cli:extract-conversation-facts%' AND f.expired_at IS NULL AND NOT (f.source = ANY($3::text[]))`, [sourceId, slug, audits()]))[0]?.n ?? 0);

export const readConversationSlotValueHash = async (exec: SqlExecutor, sourceId: string, entitySlug: string, dimension: string, validFrom: Date | string): Promise<{ value_hash: string } | null> =>
  (await rows<{ value_hash: string }>(exec, `SELECT value_hash FROM facts
      WHERE source_id=$1 AND entity_slug=$2 AND dimension=$3 AND value_hash IS NOT NULL AND expired_at IS NULL AND superseded_by IS NULL AND COALESCE(source, '') LIKE 'cli:extract-conversation-facts%'
        AND COALESCE(valid_from, created_at) <= $4::timestamptz ORDER BY COALESCE(valid_from, created_at) DESC, id DESC LIMIT 1`,
  [sourceId, entitySlug, dimension, new Date(validFrom).toISOString()]))[0] ?? null;

const TOMBSTONE_SQL = `SELECT n.ord FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) WITH ORDINALITY AS n(fact, visibility, entity_slug, source, ord)
    WHERE NOT (n.source IN ('cli:extract-conversation-facts:terminal:v2','cli:extract-conversation-facts:non-extractable:v2','cli:extract-conversation-facts:terminal') AND n.fact IN ('EXTRACTION_COMPLETE','EXTRACTION_NOT_APPLICABLE')) AND EXISTS (SELECT 1 FROM fact_purges p WHERE p.source_id=$1 AND p.visibility=n.visibility
      AND (p.subject IN ('*', n.entity_slug) OR COALESCE(strpos(n.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page
    WHERE unbacked_page.source_id = $1 AND unbacked_page.slug = n.entity_slug AND unbacked_page.deleted_at IS NULL), false)) AND p.fact_hash=gbrain_fact_fingerprint(n.fact))`;
/** With the claims' page: every claim that is not an outcome marker, flagged purged and (#10895) already superseded on that page.
 * One static string, like TOMBSTONE_SQL: the helpers' SQL is written out so no placeholder sits in a composed string. */
const PAGE_TOMBSTONE_SQL = `SELECT n.ord,
      EXISTS (SELECT 1 FROM fact_purges p WHERE p.source_id=$1 AND p.visibility=n.visibility
        AND (p.subject IN ('*', n.entity_slug) OR COALESCE(strpos(n.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page
    WHERE unbacked_page.source_id = $1 AND unbacked_page.slug = n.entity_slug AND unbacked_page.deleted_at IS NULL), false)) AND p.fact_hash=gbrain_fact_fingerprint(n.fact)) AS is_purged,
      EXISTS (SELECT 1 FROM facts f
        WHERE f.source_id=$1 AND f.source_markdown_slug=$6
          AND f.source LIKE 'cli:extract-conversation-facts%' AND f.superseded_by IS NOT NULL
          AND f.entity_slug IS NOT DISTINCT FROM n.entity_slug
          AND f.valid_from IS NOT DISTINCT FROM n.valid_from
          AND gbrain_fact_fingerprint(f.fact)=gbrain_fact_fingerprint(n.fact)) AS is_superseded
    FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $7::timestamptz[]) WITH ORDINALITY AS n(fact, visibility, entity_slug, source, valid_from, ord)
    WHERE NOT (n.source IN ('cli:extract-conversation-facts:terminal:v2','cli:extract-conversation-facts:non-extractable:v2','cli:extract-conversation-facts:terminal') AND n.fact IN ('EXTRACTION_COMPLETE','EXTRACTION_NOT_APPLICABLE'))`;
export const listPurgeTombstoneMatches = (exec: SqlExecutor, sourceId: string, c: PurgeTombstoneClaims): Promise<PurgeTombstoneMatch[]> =>
  c.page
    ? rows(exec, PAGE_TOMBSTONE_SQL, [sourceId, c.facts, c.visibilities, c.entitySlugs, c.sources, c.page.slug, c.page.validFroms])
    : rows(exec, TOMBSTONE_SQL, [sourceId, c.facts, c.visibilities, c.entitySlugs, c.sources]);

export const listHeldFactSlots = (exec: SqlExecutor, sourceId: string, slug: string): Promise<HeldFactSlotRow[]> =>
  rows(exec, 'SELECT entity_slug, dimension, value_hash, valid_from FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND dimension IS NOT NULL', [sourceId, slug]);

export const countPageConversationFacts = async (exec: SqlExecutor, sourceId: string, slug: string): Promise<number> =>
  Number((await rows<{ count: string }>(exec, `SELECT count(*)::text AS count FROM facts f WHERE f.source_id=$1 AND f.source_markdown_slug=$2
    AND f.source LIKE 'cli:extract-conversation-facts%' AND f.expired_at IS NULL AND NOT (f.source = ANY($3::text[]))`, [sourceId, slug, audits()]))[0]?.count ?? 0);

export const countConversationWindowFacts = async (exec: SqlExecutor, sourceId: string, slug: string, key: string): Promise<number> =>
  Number((await run<{ count: string }>(exec, sqlFragment`SELECT count(*)::text AS count FROM facts f WHERE f.source_id=${sourceId} AND f.source_markdown_slug=${slug}
    AND ${trustedSql(PAGE_FACTS)} AND f.expired_at IS NULL AND f.source_window IS NOT NULL AND ${trustedSql(WINDOW_KEY_SQL)} = ${key}`))[0]?.count ?? 0);

export const countConversationFactsOutsideWindows = async (exec: SqlExecutor, sourceId: string, slug: string, keys: readonly string[]): Promise<number> =>
  Number((await run<{ count: string }>(exec, sqlFragment`SELECT count(*)::text AS count FROM facts f WHERE f.source_id=${sourceId} AND f.source_markdown_slug=${slug}
    AND ${trustedSql(PAGE_FACTS)} AND NOT (f.source = ANY(${audits()}::text[])) AND f.expired_at IS NULL
    AND (f.source_window IS NULL OR NOT (${trustedSql(WINDOW_KEY_SQL)} = ANY(${[...keys]}::text[])))`))[0]?.count ?? 0);

export const findSameClaimFenceRow = async (exec: SqlExecutor, sourceId: string, slug: string, fact: string, source: string | null): Promise<{ id: number | string; visibility: string } | null> =>
  (await rows<{ id: number | string; visibility: string }>(exec, `SELECT id, visibility FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND row_num IS NOT NULL
         AND expired_at IS NULL AND fact=$3 AND source IS NOT DISTINCT FROM $4 ORDER BY id LIMIT 1`, [sourceId, slug, fact, source]))[0] ?? null;

export const findOntologyTwin = async (exec: SqlExecutor, sourceId: string, slug: string, factId: number): Promise<{ id: number | string } | null> =>
  (await rows<{ id: number | string }>(exec, `SELECT t.id FROM facts m JOIN facts t ON t.source_id = m.source_id AND t.dimension = m.dimension AND t.value_hash = m.value_hash
             AND t.valid_from = m.valid_from AND t.id <> m.id
           WHERE m.source_id=$1 AND m.id=$3 AND t.entity_slug=$2 AND t.source_markdown_slug=$2
           ORDER BY (t.expired_at IS NULL) DESC, t.id LIMIT 1`, [sourceId, slug, factId]))[0] ?? null;

export const readRelinkSource = async (exec: SqlExecutor, sourceId: string): Promise<RelinkSourceRow | null> =>
  (await rows<RelinkSourceRow>(exec, "SELECT incarnation, archived, local_path, config->>'kind' AS kind FROM sources WHERE id = $1", [sourceId]))[0] ?? null;

export const listUnbackedConversationRows = (exec: SqlExecutor, sourceId: string, slugs: string[]): Promise<UnbackedConversationRow[]> =>
  run(exec, sqlFragment`SELECT f.id, f.fact, f.context, f.visibility, f.source_markdown_slug AS slug, f.attributed_to, f.entity_slug FROM facts f
      WHERE f.source_id = ${sourceId} AND f.source_markdown_slug = ANY(${slugs}::text[]) AND ${trustedSql(UNBACKED)} AND ${trustedSql(PAGE_FACTS)} AND f.source <> ALL(${audits()}::text[])
      ORDER BY f.source_markdown_slug, f.id`);

export const listUnlinkedConversationRows = (exec: SqlExecutor, sourceId: string, slugs: string[]): Promise<UnlinkedConversationRow[]> =>
  run(exec, sqlFragment`SELECT f.id, f.fact, f.context, f.visibility, f.source_markdown_slug AS slug, f.attributed_to FROM facts f
      WHERE f.source_id = ${sourceId} AND f.source_markdown_slug = ANY(${slugs}::text[]) AND ${trustedSql(ACTIVE)} AND ${trustedSql(PAGE_FACTS)} AND f.source <> ALL(${audits()}::text[])
      ORDER BY f.source_markdown_slug, f.id`);

export const listConversationRelinkPages = async (exec: SqlExecutor, sourceId: string, q: ConversationRelinkPagesQuery): Promise<string[]> => {
  const filter = q.unbacked ? sqlFragment`${trustedSql(UNBACKED)}` : sqlFragment`${trustedSql(ACTIVE)}`;
  const untried = q.skipTried ? sqlFragment`AND NOT ${trustedSql(TRIED)}` : sqlFragment``;
  return (await run<{ slug: string }>(exec, sqlFragment`SELECT f.source_markdown_slug AS slug FROM facts f WHERE f.source_id = ${sourceId} AND f.source_markdown_slug IS NOT NULL AND ${filter} AND ${trustedSql(LINKABLE)}
        AND ${trustedSql(PAGE_FACTS)} AND f.source <> ALL(${audits()}::text[]) ${untried}
      GROUP BY f.source_markdown_slug ORDER BY COUNT(*) DESC, f.source_markdown_slug LIMIT ${q.limit}`)).map(r => r.slug);
};

export const listEntityHintPages = (exec: SqlExecutor, sourceId: string, slugs: string[]): Promise<EntityHintPageRow[]> =>
  run(exec, sqlFragment`SELECT p.slug, p.type, p.frontmatter, ${trustedSql(retiredPageSql('p'))} AS retired, ${trustedSql(folderRestrictedSql('p'))} AS folder_restricted FROM pages p
      WHERE p.source_id = ${sourceId} AND p.slug = ANY(${slugs}::text[]) AND p.deleted_at IS NULL`);

/** The page's conversation facts a replacement row may inherit an entity from: a statement per scope, as the master caller composed it. */
const retiringWindows = (scope: { replace: readonly string[]; live: readonly string[] | null }): SqlFragment => {
  const parts: SqlFragment[] = [];
  if (scope.replace.length > 0) parts.push(sqlFragment`(f.source_window IS NOT NULL AND ${trustedSql(WINDOW_KEY_SQL)} = ANY(${[...scope.replace]}::text[]))`);
  if (scope.live !== null) parts.push(sqlFragment`(f.source_window IS NULL OR NOT (${trustedSql(WINDOW_KEY_SQL)} = ANY(${[...scope.live]}::text[])))`);
  const joined = parts.length === 2 ? sqlFragment`${parts[0]!} OR ${parts[1]!}` : parts[0];
  return joined ? sqlFragment`(f.expired_at IS NULL AND (${joined}))` : sqlFragment`FALSE`;
};
export const listClearedRelinkedFacts = (exec: SqlExecutor, sourceId: string, slug: string, opts: ClearedRelinkedFactsOpts): Promise<ClearedRelinkedFactRow[]> => {
  const scope = opts.activeScope;
  const retiring = !scope || scope.kind === 'none' ? sqlFragment`FALSE` : scope.kind === 'all' ? sqlFragment`f.expired_at IS NULL` : retiringWindows(scope);
  const eligible = !scope || scope.kind === 'all' ? sqlFragment`TRUE` : scope.kind === 'none' ? sqlFragment`f.expired_at IS NOT NULL` : sqlFragment`(f.expired_at IS NOT NULL OR ${retiring})`;
  const expiry = scope ? sqlFragment`` : sqlFragment` AND f.expired_at IS NOT NULL`;
  return run(exec, sqlFragment`SELECT f.fact, f.entity_slug, f.context, (${eligible} AND ${trustedSql(RELINKED_DERIVED_ROW)}
        AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)) AS carried
      FROM facts f
      WHERE f.source_id = ${sourceId} AND f.source_markdown_slug = ${slug} AND f.fact = ANY(${[...opts.candidates]}::text[])
        AND ${trustedSql(PAGE_FACTS)}${expiry}
      ORDER BY (CASE WHEN ${retiring} THEN 0 ELSE 1 END), f.id DESC`);
};

export const countEmbeddedFactsAmong = async (exec: SqlExecutor, sourceId: string, ids: number[]): Promise<number> =>
  Number((await rows<{ n: number | string }>(exec, 'SELECT COUNT(*) AS n FROM facts WHERE source_id = $1 AND id = ANY($2::bigint[]) AND embedding IS NOT NULL', [sourceId, ids]))[0]?.n ?? 0);

export const readFactContext = async (exec: SqlExecutor, sourceId: string, id: number): Promise<{ context: string | null } | null> =>
  (await rows<{ context: string | null }>(exec, 'SELECT context FROM facts WHERE source_id=$1 AND id=$2', [sourceId, id]))[0] ?? null;

export const factRelinkAttemptsTableExists = async (exec: SqlExecutor): Promise<boolean> =>
  !!(await rows<{ t: string | null }>(exec, `SELECT to_regclass('fact_relink_attempts')::text AS t`, []))[0]?.t;

export const readReextractOutcomeRow = async (exec: SqlExecutor, sourceId: string, slug: string): Promise<ReextractOutcomeRow | null> =>
  (await rows<{ id: number | string; source_session: string | null; hash: string; effective_date: Date | string | null }>(exec,
    `SELECT f.id, f.source_session, COALESCE(p.content_hash, '') AS hash, p.effective_date FROM facts f JOIN pages p ON p.source_id = f.source_id AND p.slug = f.source_markdown_slug AND p.deleted_at IS NULL
      WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.source = $3 AND f.expired_at IS NULL ORDER BY f.id DESC LIMIT 1`, [sourceId, slug, TERMINAL_AUDIT_SOURCE]))[0] ?? null;

const UPSERT = `INSERT INTO fact_relink_attempts (source_id, fact_id, outcome, reason, tier, model, target_slug, run_id, attempted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
     ON CONFLICT (source_id, fact_id) DO UPDATE SET outcome = EXCLUDED.outcome, reason = EXCLUDED.reason, tier = EXCLUDED.tier,
       model = EXCLUDED.model, target_slug = EXCLUDED.target_slug, run_id = EXCLUDED.run_id, attempted_at = EXCLUDED.attempted_at`;
const UPSERT_KEEP_MODEL_AND_RUN = `INSERT INTO fact_relink_attempts (source_id, fact_id, outcome, reason, tier, model, target_slug, run_id, attempted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
     ON CONFLICT (source_id, fact_id) DO UPDATE SET outcome = EXCLUDED.outcome, reason = EXCLUDED.reason, tier = EXCLUDED.tier,
       target_slug = EXCLUDED.target_slug, attempted_at = EXCLUDED.attempted_at`;
export const upsertFactRelinkAttempt = async (exec: SqlExecutor, sourceId: string, a: FactRelinkAttempt, opts: { keepModelAndRun?: boolean } = {}): Promise<void> => {
  await rows(exec, opts.keepModelAndRun ? UPSERT_KEEP_MODEL_AND_RUN : UPSERT, [sourceId, a.factId, a.outcome, a.reason, a.tier, a.model, a.targetSlug, a.runId]);
};

export const listFactRelinkOutcomes = (exec: SqlExecutor, sourceId: string, factIds: number[], outcomes: string[]): Promise<Array<{ fact_id: number | string; outcome: string }>> =>
  rows(exec, `SELECT fact_id, outcome FROM fact_relink_attempts WHERE source_id = $1 AND fact_id = ANY($2::bigint[]) AND outcome = ANY($3::text[])`, [sourceId, factIds, outcomes]);

export const deleteFactRelinkMemos = async (exec: SqlExecutor, sourceId: string, tier: string, targetSlug: string): Promise<void> => {
  await rows(exec, `DELETE FROM fact_relink_attempts WHERE source_id = $1 AND tier = $2 AND target_slug = $3`, [sourceId, tier, targetSlug]);
};
