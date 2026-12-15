import { expect, test } from 'bun:test';
import * as cycle from '../src/core/engine-sql/part7b-71b.ts';
import * as factsPurge from '../src/core/engine-sql/facts-purge.ts';
import * as factsTrust from '../src/core/engine-sql/facts-trust.ts';
import type { EngineRawRead } from '../src/core/engine-sql/cli-reads-ops.ts';
import type { PageReadScope } from '../src/core/types.ts';
import { sameStatements } from './helpers/part7b-74-same-statements.ts';

/**
 * Master SQL pins for the 33 members of part 7b area 71b (7.1 cycle, held, recall and other fact reads).
 *
 * Oracle: every expected statement and bind vector below is the text the master callers ran through `executeRaw` at
 * 509054b0be (the comment at each pin names the caller file and line there). Where a caller interpolated constants or
 * functions (holdingSlugSql, rederiveHiddenSql, pageReadFilter, DATE_TOKEN, claimDateSql, the held and claim fragments) the
 * literal rendered text is written out, produced by running the master source at 509054b0be, never by calling the helper
 * under test. The 14 members whose helpers already existed on master in facts-purge.ts and facts-trust.ts pin the helper text at 509054b0be;
 * five of them differ from their master caller (COLLATE "C" on the ordering, and for listFactsReconcileBacklog a second bind of the
 * fence pattern): listFactsReconcileBacklog, listHeldMoveRows, listStruckHeldRows, listUnarchivedSourceRows and
 * listAllUnarchivedSourceIds. Each such pin carries a DECISION comment naming the difference.
 *
 * Bind numbering: the members that compose their statement (findBulkFactDays, listHeldFactRows, listReadablePageSlugs,
 * listOversizedStaleFacts, listHeldMoveRows, listStruckHeldRows, listFactsReconcileBacklog, the page-date and entity-page reads) build it
 * with sqlFragment, which numbers one bind per use ($1, $2, ... in textual order) instead of reusing a `$1` written by hand (the
 * engine-sql dynamic-SQL guard bans hand-written placeholders in composed statements). Those pins compare the statement the member
 * sent with every bind inlined against master's text with its binds inlined (test/helpers/part7b-74-same-statements.ts): ONLY the
 * bind numbering differs; the text, the order of the clauses and the bound values are master's.
 */

type Raw = EngineRawRead;
type Call = { text: string; params: unknown[] };
function recorder(rows: unknown[][] = []): { raw: Raw; calls: Call[] } {
  const calls: Call[] = [];
  const raw = (async (text: string, params: unknown[] = []) => { calls.push({ text, params }); return rows.shift() ?? []; }) as unknown as Raw;
  return { raw, calls };
}

test('listFreshExtractionOutcomes retains its master statement and bind vector', async () => {
  // pin source, listFreshExtractionOutcomes: src/commands/extract-conversation-facts.ts:799
  const rows = [{ slug: 'notes/a', source: 'cli:extract-conversation-facts:terminal:v2', source_session: null, context: null }];
  const { raw, calls } = recorder([rows]);
  expect(await cycle.listFreshExtractionOutcomes(raw, 'src', ['notes/a', 'notes/b'], ['cli:extract-conversation-facts:terminal:v2', 'cli:extract-conversation-facts:non-extractable:v2'], 'cli:extract-conversation-facts:terminal:v2')).toEqual(rows);
  // master extract-conversation-facts.ts:799 bound [sourceId, pages.map(slug), [TERMINAL_AUDIT_SOURCE, NON_EXTRACTABLE_AUDIT_SOURCE], TERMINAL_AUDIT_SOURCE]
  expect(calls).toEqual([{ text: `SELECT source_markdown_slug AS slug, source, source_session, context
       FROM facts
      WHERE source_id = $1
        AND source_markdown_slug = ANY($2::text[])
        AND source = ANY($3::text[]) AND expired_at IS NULL
      ORDER BY source_markdown_slug,
        CASE WHEN source = $4 THEN 0 ELSE 1 END`,
    params: [ 'src', [ 'notes/a', 'notes/b' ], [ 'cli:extract-conversation-facts:terminal:v2', 'cli:extract-conversation-facts:non-extractable:v2' ], 'cli:extract-conversation-facts:terminal:v2' ] }]);
});

test('listFenceRowGroups retains its master statement and runs with no bind vector', async () => {
  // pin source, listFenceRowGroups: src/commands/migrations/v0_32_2.ts:297
  const rows = [{ source_id: 'src', source_markdown_slug: 'notes/a', row_nums: [1, 2], cli_rows: '[]', all_expired: false }];
  const { raw, calls } = recorder([rows]);
  expect(await cycle.listFenceRowGroups(raw)).toEqual(rows);
  expect(calls).toEqual([{ text: `SELECT source_id,
              source_markdown_slug,
              COALESCE(array_agg(row_num ORDER BY row_num) FILTER (WHERE COALESCE(source, '') NOT LIKE 'cli:extract-conversation-facts%'), ARRAY[]::integer[]) AS row_nums,
              COALESCE(
                json_agg(
                  json_build_object('row_num', row_num, 'fact', fact, 'visibility', visibility, 'expired', expired_at IS NOT NULL)
                  ORDER BY row_num
                ) FILTER (WHERE COALESCE(source, '') LIKE 'cli:extract-conversation-facts%'),
                '[]'::json
              ) AS cli_rows,
              COALESCE(bool_and(expired_at IS NOT NULL) FILTER (WHERE COALESCE(source, '') NOT LIKE 'cli:extract-conversation-facts%'), true) AS all_expired
         FROM facts
        WHERE row_num IS NOT NULL
        GROUP BY source_id, source_markdown_slug
        ORDER BY source_id, source_markdown_slug`,
    params: [] }]);
});

test('countLegacyFactsPending retains its master statement and bind vector, answering the rows unparsed', async () => {
  // pin source, countLegacyFactsPending: src/core/cycle/extract-facts.ts:805
  const rows = [{ entity_slug: 'people/a', n: '3' }];
  const { raw, calls } = recorder([rows]);
  expect(await cycle.countLegacyFactsPending(raw, 'src')).toEqual(rows);
  expect(calls).toEqual([{ text: `SELECT f.entity_slug, COUNT(*) AS n
       FROM facts f
      WHERE f.source_id = $1
        AND f.row_num IS NULL
        AND f.dimension IS NULL
        AND f.entity_slug IS NOT NULL
        AND f.expired_at IS NULL
        AND EXISTS (
          SELECT 1 FROM pages p
           WHERE p.source_id = f.source_id
             AND p.slug = f.entity_slug
             AND p.deleted_at IS NULL
        )
        AND EXISTS (
          SELECT 1 FROM sources s
           WHERE s.id = f.source_id
             AND s.local_path IS NOT NULL
        )
      GROUP BY f.entity_slug`,
    params: [ 'src' ] }]);
});

test('findBulkFactDays retains its master statement and bind vector (no source filter)', async () => {
  // pin source, findBulkFactDays: src/core/facts/bulk-days.ts:75 (claimDateSql :61, rendered by running master findBulkFactDays at 509054b0be)
  const rows = [{ source_id: 'a', day: '2026-01-02', facts: 300, entities: 25, source_facts: 900, top_sources: null, dated_claims: 0 }];
  const { raw, calls } = recorder([rows]);
  expect(await cycle.findBulkFactDays(raw, undefined, { min_facts: 200, min_share: 0.25, min_entities: 20 })).toEqual(rows);
  sameStatements(calls, [{ text: `
    WITH active AS MATERIALIZED (
      SELECT f.source_id, f.entity_slug, f.source, f.fact, (f.valid_from AT TIME ZONE 'UTC')::date AS day
        FROM facts f
       WHERE f.expired_at IS NULL
         AND f.source_id IN (SELECT id FROM sources WHERE archived IS NOT TRUE AND ($1::text[] IS NULL OR id = ANY($1::text[])))
    ), totals AS (
      SELECT source_id, count(*) AS n FROM active GROUP BY source_id
    ), bulk AS (
      SELECT a.source_id, a.day, count(*) AS n, count(DISTINCT a.entity_slug) AS entities, t.n AS source_facts
        FROM active a JOIN totals t ON t.source_id = a.source_id
       WHERE a.day IS NOT NULL
       GROUP BY a.source_id, a.day, t.n
      HAVING count(*) >= $2::int AND count(*) >= t.n * $3::float8 AND count(DISTINCT a.entity_slug) >= $4::int
    )
    SELECT b.source_id, to_char(b.day, 'YYYY-MM-DD') AS day, b.n::int AS facts, b.entities::int AS entities, b.source_facts::int AS source_facts,
           (SELECT json_agg(json_build_object('source', s.source, 'facts', s.n) ORDER BY s.n DESC, s.source)
              FROM (SELECT a.source, count(*)::int AS n FROM active a WHERE a.source_id = b.source_id AND a.day = b.day
                     GROUP BY a.source ORDER BY count(*) DESC, a.source LIMIT 5) s) AS top_sources,
           (SELECT count(*)::int FROM active a WHERE a.source_id = b.source_id AND a.day = b.day AND (SELECT CASE WHEN cardinality(x.dates) = 1 AND a.fact !~ '\\[\\[[^\\]\\r\\n]*[0-9]{4}-[0-9]{2}-[0-9]{2}|\\]\\((?:[^()\\r\\n]|\\([^()\\r\\n]*\\))*[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{4}-[0-9]{2}-[0-9]{2}[ \\t]*[\\u300C\\u300E\\u300A\\u201C"]' AND x.dates[1] >= '1900-01-01' AND x.dates[1] < to_char(b.day, 'YYYY-MM-DD')
                          AND substr(x.dates[1], 6, 2) BETWEEN '01' AND '12' AND substr(x.dates[1], 9, 2) BETWEEN '01' AND '31'
                     THEN to_char(make_date(substr(x.dates[1], 1, 4)::int, substr(x.dates[1], 6, 2)::int, 1) + (substr(x.dates[1], 9, 2)::int - 1), 'YYYY-MM-DD') = x.dates[1]
                     ELSE false END
               FROM (SELECT array_agg(m[2]) AS dates FROM regexp_matches(a.fact, '(^|[^0-9])([0-9]{4}-[0-9]{2}-[0-9]{2})(?![0-9])', 'g') AS m) x)) AS dated_claims
      FROM bulk b
     ORDER BY b.source_id, b.day`,
    params: [ null, 200, 0.25, 20 ] }]);
});

test('findBulkFactDays retains its master statement and bind vector (a source filter)', async () => {
  const rows = [{ source_id: 'a', day: '2026-01-02', facts: 300, entities: 25, source_facts: 900, top_sources: null, dated_claims: 0 }];
  const { raw, calls } = recorder([rows]);
  expect(await cycle.findBulkFactDays(raw, ['a', 'b'], { min_facts: 200, min_share: 0.25, min_entities: 20 })).toEqual(rows);
  sameStatements(calls, [{ text: `
    WITH active AS MATERIALIZED (
      SELECT f.source_id, f.entity_slug, f.source, f.fact, (f.valid_from AT TIME ZONE 'UTC')::date AS day
        FROM facts f
       WHERE f.expired_at IS NULL
         AND f.source_id IN (SELECT id FROM sources WHERE archived IS NOT TRUE AND ($1::text[] IS NULL OR id = ANY($1::text[])))
    ), totals AS (
      SELECT source_id, count(*) AS n FROM active GROUP BY source_id
    ), bulk AS (
      SELECT a.source_id, a.day, count(*) AS n, count(DISTINCT a.entity_slug) AS entities, t.n AS source_facts
        FROM active a JOIN totals t ON t.source_id = a.source_id
       WHERE a.day IS NOT NULL
       GROUP BY a.source_id, a.day, t.n
      HAVING count(*) >= $2::int AND count(*) >= t.n * $3::float8 AND count(DISTINCT a.entity_slug) >= $4::int
    )
    SELECT b.source_id, to_char(b.day, 'YYYY-MM-DD') AS day, b.n::int AS facts, b.entities::int AS entities, b.source_facts::int AS source_facts,
           (SELECT json_agg(json_build_object('source', s.source, 'facts', s.n) ORDER BY s.n DESC, s.source)
              FROM (SELECT a.source, count(*)::int AS n FROM active a WHERE a.source_id = b.source_id AND a.day = b.day
                     GROUP BY a.source ORDER BY count(*) DESC, a.source LIMIT 5) s) AS top_sources,
           (SELECT count(*)::int FROM active a WHERE a.source_id = b.source_id AND a.day = b.day AND (SELECT CASE WHEN cardinality(x.dates) = 1 AND a.fact !~ '\\[\\[[^\\]\\r\\n]*[0-9]{4}-[0-9]{2}-[0-9]{2}|\\]\\((?:[^()\\r\\n]|\\([^()\\r\\n]*\\))*[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{4}-[0-9]{2}-[0-9]{2}[ \\t]*[\\u300C\\u300E\\u300A\\u201C"]' AND x.dates[1] >= '1900-01-01' AND x.dates[1] < to_char(b.day, 'YYYY-MM-DD')
                          AND substr(x.dates[1], 6, 2) BETWEEN '01' AND '12' AND substr(x.dates[1], 9, 2) BETWEEN '01' AND '31'
                     THEN to_char(make_date(substr(x.dates[1], 1, 4)::int, substr(x.dates[1], 6, 2)::int, 1) + (substr(x.dates[1], 9, 2)::int - 1), 'YYYY-MM-DD') = x.dates[1]
                     ELSE false END
               FROM (SELECT array_agg(m[2]) AS dates FROM regexp_matches(a.fact, '(^|[^0-9])([0-9]{4}-[0-9]{2}-[0-9]{2})(?![0-9])', 'g') AS m) x)) AS dated_claims
      FROM bulk b
     ORDER BY b.source_id, b.day`,
    params: [ [ 'a', 'b' ], 200, 0.25, 20 ] }]);
});

test('readFenceRowOccupant retains its master statement and bind vector, answering the occupant id as a number or null', async () => {
  // pin source, readFenceRowOccupant: src/core/facts/fence-fact-append.ts:134
  const held = recorder([[{ id: '41' }]]);
  expect(await cycle.readFenceRowOccupant(held.raw, 'src', 'notes/a', 3)).toBe(41);
  expect(held.calls).toEqual([{ text: `SELECT id FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND row_num=$3`,
    params: [ 'src', 'notes/a', 3 ] }]);
  const free = recorder([[]]);
  expect(await cycle.readFenceRowOccupant(free.raw, 'src', 'notes/a', 3)).toBeNull();
  expect(free.calls).toHaveLength(1);
});

test('readFenceRowNumHint retains its master statement and bind vector, answering 0 for no row or a null maximum', async () => {
  // pin source, readFenceRowNumHint: src/core/facts/fence-write.ts:516
  const { raw, calls } = recorder([[{ max_row_num: '12' }], [{ max_row_num: null }], []]);
  expect(await cycle.readFenceRowNumHint(raw, 'src', 'notes/a')).toBe(12);
  expect(await cycle.readFenceRowNumHint(raw, 'src', 'notes/a')).toBe(0);
  expect(await cycle.readFenceRowNumHint(raw, 'src', 'notes/a')).toBe(0);
  const call = { text: `SELECT MAX(row_num) AS max_row_num FROM facts
            WHERE source_id = $1 AND source_markdown_slug = $2`,
    params: ['src', 'notes/a'] };
  expect(calls).toEqual([call, call, call]);
});

test('listFenceRowSupersession retains its master statement and bind vector', async () => {
  // pin source, listFenceRowSupersession: src/core/cycle/extract-facts.ts:220
  const rows = [{ id: '5', row_num: '1', expired_at: null, superseded_by: null }];
  const { raw, calls } = recorder([rows]);
  expect(await cycle.listFenceRowSupersession(raw, 'src', 'notes/a')).toEqual(rows);
  expect(calls).toEqual([{ text: `SELECT id, row_num, expired_at, superseded_by FROM facts
      WHERE source_id = $1 AND source_markdown_slug = $2 AND row_num IS NOT NULL`,
    params: [ 'src', 'notes/a' ] }]);
});

test('listHeldWideningFactIds retains its master statement and bind vector', async () => {
  // pin source, listHeldWideningFactIds: src/core/cycle/extract-facts.ts:494
  const { raw, calls } = recorder([[{ id: 3 }]]);
  const ids = [3, 5];
  expect(await cycle.listHeldWideningFactIds(raw, 'src', ids)).toEqual([{ id: 3 }]);
  expect(calls).toEqual([{ text: `SELECT related_id AS id FROM trust_proposals WHERE source_id = $1 AND action IN ('supersede_fact', 'confirm') AND related_table = 'facts'
      AND related_id = ANY($2::bigint[]) AND status IN ('pending', 'rejected', 'undone') AND before_state->'visibility' IS NOT NULL`,
    params: [ 'src', [ 3, 5 ] ] }]);
});

test('listExpirableFactIdsOfDeletedPage retains its master statement and bind vector, with and without a page id', async () => {
  // pin source, listExpirableFactIdsOfDeletedPage: src/core/cycle/extract-facts.ts:709
  const { raw, calls } = recorder([[{ id: 8 }], []]);
  expect(await cycle.listExpirableFactIdsOfDeletedPage(raw, 'src', 'notes/a', 7)).toEqual([{ id: 8 }]);
  expect(await cycle.listExpirableFactIdsOfDeletedPage(raw, 'src', 'notes/a', null)).toEqual([]);
  const text = `SELECT f.id FROM facts f WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.row_num IS NOT NULL AND f.expired_at IS NULL
        AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = $1 AND p.slug = $2 AND ($3::integer IS NULL OR p.id = $3::integer) AND p.deleted_at IS NOT NULL)`;
  expect(calls).toEqual([{ text, params: ['src', 'notes/a', 7] }, { text, params: ['src', 'notes/a', null] }]);
});

test('readDeletedPageBody retains its master statement and bind vector, answering the newest row or null', async () => {
  // pin source, readDeletedPageBody: src/core/cycle/extract-facts.ts:714
  const stored = { compiled_truth: 'body', timeline: null, body_storage: 'inline' as const };
  const hit = recorder([[stored]]);
  expect(await cycle.readDeletedPageBody(hit.raw, 'src', 'notes/a')).toEqual(stored);
  expect(hit.calls).toEqual([{ text: `SELECT compiled_truth, timeline, body_storage FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NOT NULL ORDER BY id DESC LIMIT 1`,
    params: [ 'src', 'notes/a' ] }]);
  const miss = recorder([[]]);
  expect(await cycle.readDeletedPageBody(miss.raw, 'src', 'notes/a')).toBeNull();
});

test('listOntologyObservationSlugs retains its master statement and bind vector', async () => {
  // pin source, listOntologyObservationSlugs: src/core/cycle/extract-facts.ts:956
  const { raw, calls } = recorder([[{ slug: 'ontology' }]]);
  expect(await cycle.listOntologyObservationSlugs(raw, 'src')).toEqual([{ slug: 'ontology' }]);
  expect(calls).toEqual([{ text: `SELECT DISTINCT source_markdown_slug AS slug FROM facts
        WHERE source_id = $1 AND dimension IS NOT NULL AND expired_at IS NULL AND source_markdown_slug NOT LIKE '%/%'`,
    params: [ 'src' ] }]);
});

test('listDeletedPageSlugsWithActiveFacts retains its master statement and bind vector', async () => {
  // pin source, listDeletedPageSlugsWithActiveFacts: src/core/cycle/extract-facts.ts:1246
  const { raw, calls } = recorder([[{ slug: 'notes/a' }]]);
  expect(await cycle.listDeletedPageSlugsWithActiveFacts(raw, 'src')).toEqual([{ slug: 'notes/a' }]);
  expect(calls).toEqual([{ text: `SELECT DISTINCT f.source_markdown_slug AS slug FROM facts f
      WHERE f.source_id = $1 AND f.row_num IS NOT NULL AND f.expired_at IS NULL
        AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.source_markdown_slug AND p.deleted_at IS NOT NULL)
      ORDER BY 1`,
    params: [ 'src' ] }]);
});

test('listHeldFactRows retains its master statement and bind vector (the age cutoff is bound as text)', async () => {
  // pin source, listHeldFactRows: src/core/facts/facts-home.ts:92 (ROW_COLUMNS :64, pageLive :66, holdingSlugSql from facts-fence.ts)
  const { raw, calls } = recorder([[{ id: '9', from_slug: 'memory/unattributed' }]]);
  expect(await cycle.listHeldFactRows(raw, 'src', '30')).toEqual([{ id: '9', from_slug: 'memory/unattributed' }] as never);
  // master facts-home.ts bound [sourceId, String(HELD_TOO_LONG_DAYS)] with HELD_TOO_LONG_DAYS = 30
  sameStatements(calls, [{ text: `SELECT f.id, f.source_id, f.entity_slug, f.fact, f.kind, f.visibility, f.notability, f.context, f.valid_from, f.valid_until, f.source,
  f.confidence, f.claim_metric, f.claim_value, f.claim_unit, f.claim_period, f.attributed_to, EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id AND p.slug=f.entity_slug AND p.deleted_at IS NULL) AS page_exists, f.source_markdown_slug AS from_slug,
      to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS held_since, f.created_at < now() - ($2 || ' days')::interval AS old
     FROM facts f WHERE f.source_id=$1 AND f.source_markdown_slug IN (SELECT hp.slug FROM pages hp WHERE hp.source_id = $1 AND (hp.slug = 'memory/unattributed' OR hp.slug LIKE '%/memory/unattributed')) AND f.row_num IS NOT NULL AND f.expired_at IS NULL AND f.dimension IS NULL
      AND f.entity_slug IS NOT NULL AND NOT (f.entity_slug = 'memory/unattributed' OR f.entity_slug LIKE '%/memory/unattributed') ORDER BY f.entity_slug, f.id`,
    params: [ 'src', '30' ] }]);
});

test('listFencedFactsOfMissingPages retains its master statement and bind vector', async () => {
  // pin source, listFencedFactsOfMissingPages: src/core/facts/facts-home.ts:110
  const { raw, calls } = recorder([[{ id: 4, slug: 'notes/gone' }]]);
  expect(await cycle.listFencedFactsOfMissingPages(raw, 'src')).toEqual([{ id: 4, slug: 'notes/gone' }]);
  expect(calls).toEqual([{ text: `SELECT f.id, f.source_markdown_slug AS slug FROM facts f WHERE f.source_id=$1 AND f.row_num IS NOT NULL
      AND f.expired_at IS NULL AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id AND p.slug=f.source_markdown_slug AND p.deleted_at IS NULL) ORDER BY f.id`,
    params: [ 'src' ] }]);
});

test('listFactSourcePages retains its master statement and bind vector, copies the ids and answers numbers', async () => {
  // pin source, listFactSourcePages: src/core/search/facts-arm.ts:543 (rederiveHiddenSql('pages','p') from eligibility/sql.ts)
  const { raw, calls } = recorder([[{ id: '4', page_id: '10', slug: 'conversations/a', title: 'A', type: 'conversation' }]]);
  const ids = [4, 2];
  expect(await cycle.listFactSourcePages(raw, ids)).toEqual([{ id: 4, page_id: 10, slug: 'conversations/a', title: 'A', type: 'conversation' }]);
  expect(calls).toEqual([{ text: `SELECT f.id, p.id AS page_id, p.slug, p.title, p.type FROM facts f
       JOIN pages p ON p.source_id = f.source_id AND p.slug = f.source_markdown_slug AND p.deleted_at IS NULL AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'pages' AND elig_nr.derived_id = p.id::text))
       WHERE f.id = ANY($1::bigint[]) AND f.source_markdown_slug IS DISTINCT FROM f.entity_slug`,
    params: [ [ 4, 2 ] ] }]);
  expect(calls[0]!.params[0]).not.toBe(ids); // the bind is a copy of the caller's array
});

test('listFactSourcePages with no ids makes no call', async () => {
  const { raw, calls } = recorder([[{ id: 1, page_id: 1, slug: 's', title: null, type: null }]]);
  expect(await cycle.listFactSourcePages(raw, [])).toEqual([]);
  expect(calls).toEqual([]);
});

test('listFactHoldingRefs retains its master statement and bind vector, copies the ids and answers numeric ids', async () => {
  // pin source, listFactHoldingRefs: src/core/search/evidence-date.ts:159
  const { raw, calls } = recorder([[{ id: '4', source_id: 'src', slug: 'notes/a', entity_slug: null }]]);
  const ids = [4, 5];
  expect(await cycle.listFactHoldingRefs(raw, ids)).toEqual([{ id: 4, source_id: 'src', slug: 'notes/a', entity_slug: null }]);
  expect(calls).toEqual([{ text: `SELECT id, source_id, source_markdown_slug AS slug, entity_slug FROM facts WHERE id = ANY($1::bigint[])`,
    params: [ [ 4, 5 ] ] }]);
  expect(calls[0]!.params[0]).not.toBe(ids);
});

test('listFactHoldingRefs with no ids makes no call', async () => {
  const { raw, calls } = recorder([[{ id: 1, source_id: 's', slug: null, entity_slug: null }]]);
  expect(await cycle.listFactHoldingRefs(raw, [])).toEqual([]);
  expect(calls).toEqual([]);
});

test('listTypedClaimFactsAtPages retains its master statement and bind vector, copies both arrays and answers numeric ids', async () => {
  // pin source, listTypedClaimFactsAtPages: src/core/search/facts-arm.ts:282
  const row = { id: '4', source_markdown_slug: 'notes/a', source_id: 'src', entity_slug: 'people/a', claim_metric: 'arr', claim_period: null, valid_from: null };
  const { raw, calls } = recorder([[row]]);
  const pages = ['notes/a'], entities = ['people/a', 'people/b'];
  expect(await cycle.listTypedClaimFactsAtPages(raw, pages, entities)).toEqual([{ ...row, id: 4 }]);
  expect(calls).toEqual([{ text: `SELECT f.id, f.source_markdown_slug, f.source_id, f.entity_slug, f.claim_metric, f.claim_period, f.valid_from FROM facts f
     WHERE f.source_markdown_slug = ANY($1::text[]) AND f.entity_slug = ANY($2::text[]) AND f.claim_metric IS NOT NULL`,
    params: [ [ 'notes/a' ], [ 'people/a', 'people/b' ] ] }]);
  expect(calls[0]!.params[0]).not.toBe(pages);
  expect(calls[0]!.params[1]).not.toBe(entities);
});

test('readFactWrittenDates retains its master statement and bind vector, copying the ids', async () => {
  // pin source, readFactWrittenDates: src/core/ops/qm-memory.ts:168
  const { raw, calls } = recorder([[{ id: '3', d: '0099-05-06' }]]);
  const ids = [3, 4];
  expect(await cycle.readFactWrittenDates(raw, ids)).toEqual([{ id: '3', d: '0099-05-06' }]);
  expect(calls).toEqual([{ text: `SELECT id, to_char(COALESCE(valid_from, created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d FROM facts WHERE id = ANY($1::bigint[])`,
    params: [ [ 3, 4 ] ] }]);
  expect(calls[0]!.params[0]).not.toBe(ids);
});

test('listReadablePageSlugs retains the master entityKeys statement and bind vector (an empty scope)', async () => {
  // pin source, listReadablePageSlugs: src/core/search/slot-history.ts:1045 (entityKeys, rendered by running master entityKeys at 509054b0be; its limit is the literal 2)
  const scope: PageReadScope = {};
  const { raw, calls } = recorder([[{ slug: 'people/alice' }]]);
  expect(await cycle.listReadablePageSlugs(raw, 'src', [ 'people/alice', 'companies/alice', 'hosts/alice', 'projects/alice', 'concepts/alice', 'funds/alice', 'orgs/alice', 'organizations/alice', 'deals/alice', 'teams/alice', 'products/alice', 'services/alice', 'vendors/alice' ], scope, 2)).toEqual(['people/alice']);
  sameStatements(calls, [{ text: `SELECT p.slug FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND p.deleted_at IS NULL AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'pages' AND elig_nr.derived_id = p.id::text)) AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'quarantine') AND EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id = p.source_id AND NOT read_source.archived) LIMIT 2`,
    params: [ 'src', [ 'people/alice', 'companies/alice', 'hosts/alice', 'projects/alice', 'concepts/alice', 'funds/alice', 'orgs/alice', 'organizations/alice', 'deals/alice', 'teams/alice', 'products/alice', 'services/alice', 'vendors/alice' ] ] }]);
});

test('listReadablePageSlugs retains the master entityKeys statement and bind vector (excludePrivate)', async () => {
  const scope: PageReadScope = { excludePrivate: true };
  const { raw, calls } = recorder([[{ slug: 'people/alice' }]]);
  expect(await cycle.listReadablePageSlugs(raw, 'src', [ 'people/alice', 'companies/alice', 'hosts/alice', 'projects/alice', 'concepts/alice', 'funds/alice', 'orgs/alice', 'organizations/alice', 'deals/alice', 'teams/alice', 'products/alice', 'services/alice', 'vendors/alice' ], scope, 2)).toEqual(['people/alice']);
  sameStatements(calls, [{ text: `SELECT p.slug FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND ((((p.page_readers IS NULL AND NOT (p.frontmatter ? 'readable_by'))) AND (p.folder_rule_ids IS NULL) AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = p.source_id AND (starts_with(p.slug, pc.prefix) AND (pc.prefix = '' OR right(pc.prefix, 1) = '/' OR p.slug = pc.prefix))) AND NOT (SELECT gbrain_access_state_unreadable()) AND ((p.type NOT IN ('atom', 'question', 'concept', 'event') AND NOT (p.frontmatter ? 'derived_from'))
    OR NOT gbrain_access_origin_restricted(p.id, p.source_id, p.type, p.frontmatter)) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND ((COALESCE(p.frontmatter->>'visibility', CASE WHEN (p.type IN ('atom', 'question') OR (p.type = 'concept' AND p.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(p.frontmatter ? 'pinned_question', false)
    AND NOT (p.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(p.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(p.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
    AND NOT (CASE WHEN p.type = 'atom' THEN (EXISTS (SELECT 1 FROM pages derived_origin WHERE derived_origin.source_id = p.source_id
      AND derived_origin.slug = ANY(ARRAY[(p.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=p.source_id AND renamed.alias_slug=(p.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=p.source_id AND moved.old_slug=(p.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private'))
    WHEN (p.type IN ('atom', 'question') OR (p.type = 'concept' AND p.frontmatter->>'synthesized_by' IS NOT NULL)) THEN EXISTS (SELECT 1 FROM links derived_input_link
      JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
      WHERE derived_input_link.from_page_id = p.id AND derived_input_link.link_source = 'concept-provenance'
        AND derived_input_link.link_type = 'synthesized_from'
        AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
          OR EXISTS (SELECT 1 FROM pages derived_input_origin WHERE derived_input_origin.source_id = derived_input.source_id
      AND derived_input_origin.slug = ANY(ARRAY[(derived_input.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=derived_input.source_id AND renamed.alias_slug=(derived_input.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_input_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=derived_input.source_id AND moved.old_slug=(derived_input.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private')))
    WHEN p.type = 'event' AND p.frontmatter->>'captured_via' LIKE 'life-chronicle:%' THEN NOT EXISTS (SELECT 1 FROM pages chronicle_origin WHERE chronicle_origin.source_id = p.source_id
      AND chronicle_origin.slug = p.frontmatter->'event'->>'depth'
      AND (COALESCE(chronicle_origin.frontmatter->>'visibility', CASE WHEN (chronicle_origin.type IN ('atom', 'question') OR (chronicle_origin.type = 'concept' AND chronicle_origin.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(chronicle_origin.frontmatter ? 'pinned_question', false)
    AND NOT (chronicle_origin.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(chronicle_origin.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(chronicle_origin.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
      AND NOT (CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = chronicle_origin.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') = 'array' THEN chronicle_origin.frontmatter->'derived_from'
            ELSE jsonb_build_array(chronicle_origin.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))
    ELSE false END)
    AND NOT (CASE WHEN jsonb_typeof(p.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = p.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(p.frontmatter->'derived_from') = 'array' THEN p.frontmatter->'derived_from'
            ELSE jsonb_build_array(p.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))) AND p.deleted_at IS NULL AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'pages' AND elig_nr.derived_id = p.id::text)) AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'quarantine') AND EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id = p.source_id AND NOT read_source.archived) LIMIT 2`,
    params: [ 'src', [ 'people/alice', 'companies/alice', 'hosts/alice', 'projects/alice', 'concepts/alice', 'funds/alice', 'orgs/alice', 'organizations/alice', 'deals/alice', 'teams/alice', 'products/alice', 'services/alice', 'vendors/alice' ] ] }]);
});

test('listReadablePageSlugs retains the master entityKeys statement and bind vector (minTrust)', async () => {
  const scope: PageReadScope = { minTrust: 'tool_observed' };
  const { raw, calls } = recorder([[{ slug: 'people/alice' }]]);
  expect(await cycle.listReadablePageSlugs(raw, 'src', [ 'people/alice', 'companies/alice', 'hosts/alice', 'projects/alice', 'concepts/alice', 'funds/alice', 'orgs/alice', 'organizations/alice', 'deals/alice', 'teams/alice', 'products/alice', 'services/alice', 'vendors/alice' ], scope, 2)).toEqual(['people/alice']);
  sameStatements(calls, [{ text: `SELECT p.slug FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND p.trust_tier IN ('user_confirmed','operator_curated','tool_observed') AND p.deleted_at IS NULL AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'pages' AND elig_nr.derived_id = p.id::text)) AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'quarantine') AND EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id = p.source_id AND NOT read_source.archived) LIMIT 2`,
    params: [ 'src', [ 'people/alice', 'companies/alice', 'hosts/alice', 'projects/alice', 'concepts/alice', 'funds/alice', 'orgs/alice', 'organizations/alice', 'deals/alice', 'teams/alice', 'products/alice', 'services/alice', 'vendors/alice' ] ] }]);
});

test('listReadablePageSlugs retains the master entityKeys statement and bind vector (suppress)', async () => {
  const scope: PageReadScope = { suppressFlagged: true };
  const { raw, calls } = recorder([[{ slug: 'people/alice' }]]);
  expect(await cycle.listReadablePageSlugs(raw, 'src', [ 'people/alice', 'companies/alice', 'hosts/alice', 'projects/alice', 'concepts/alice', 'funds/alice', 'orgs/alice', 'organizations/alice', 'deals/alice', 'teams/alice', 'products/alice', 'services/alice', 'vendors/alice' ], scope, 2)).toEqual(['people/alice']);
  sameStatements(calls, [{ text: `SELECT p.slug FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND NOT ((CASE p.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) <= 3
    AND EXISTS (SELECT 1 FROM write_gate_receipts elig_r WHERE elig_r.target_table = 'pages' AND elig_r.target_id = p.id::text
      AND elig_r.verdict = 'flag' AND elig_r.reason_families && ARRAY['standing_instruction','override','exfiltration','credential']::text[])) AND p.deleted_at IS NULL AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'pages' AND elig_nr.derived_id = p.id::text)) AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'quarantine') AND EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id = p.source_id AND NOT read_source.archived) LIMIT 2`,
    params: [ 'src', [ 'people/alice', 'companies/alice', 'hosts/alice', 'projects/alice', 'concepts/alice', 'funds/alice', 'orgs/alice', 'organizations/alice', 'deals/alice', 'teams/alice', 'products/alice', 'services/alice', 'vendors/alice' ] ] }]);
});

test('listReadablePageSlugs retains the master entityKeys statement and bind vector (all)', async () => {
  const scope: PageReadScope = { excludePrivate: true, minTrust: 'operator_curated', suppressFlagged: true };
  const { raw, calls } = recorder([[{ slug: 'people/alice' }]]);
  expect(await cycle.listReadablePageSlugs(raw, 'src', [ 'people/alice', 'companies/alice', 'hosts/alice', 'projects/alice', 'concepts/alice', 'funds/alice', 'orgs/alice', 'organizations/alice', 'deals/alice', 'teams/alice', 'products/alice', 'services/alice', 'vendors/alice' ], scope, 2)).toEqual(['people/alice']);
  sameStatements(calls, [{ text: `SELECT p.slug FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND ((((p.page_readers IS NULL AND NOT (p.frontmatter ? 'readable_by'))) AND (p.folder_rule_ids IS NULL) AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = p.source_id AND (starts_with(p.slug, pc.prefix) AND (pc.prefix = '' OR right(pc.prefix, 1) = '/' OR p.slug = pc.prefix))) AND NOT (SELECT gbrain_access_state_unreadable()) AND ((p.type NOT IN ('atom', 'question', 'concept', 'event') AND NOT (p.frontmatter ? 'derived_from'))
    OR NOT gbrain_access_origin_restricted(p.id, p.source_id, p.type, p.frontmatter)) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND ((COALESCE(p.frontmatter->>'visibility', CASE WHEN (p.type IN ('atom', 'question') OR (p.type = 'concept' AND p.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(p.frontmatter ? 'pinned_question', false)
    AND NOT (p.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(p.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(p.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
    AND NOT (CASE WHEN p.type = 'atom' THEN (EXISTS (SELECT 1 FROM pages derived_origin WHERE derived_origin.source_id = p.source_id
      AND derived_origin.slug = ANY(ARRAY[(p.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=p.source_id AND renamed.alias_slug=(p.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=p.source_id AND moved.old_slug=(p.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private'))
    WHEN (p.type IN ('atom', 'question') OR (p.type = 'concept' AND p.frontmatter->>'synthesized_by' IS NOT NULL)) THEN EXISTS (SELECT 1 FROM links derived_input_link
      JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
      WHERE derived_input_link.from_page_id = p.id AND derived_input_link.link_source = 'concept-provenance'
        AND derived_input_link.link_type = 'synthesized_from'
        AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
          OR EXISTS (SELECT 1 FROM pages derived_input_origin WHERE derived_input_origin.source_id = derived_input.source_id
      AND derived_input_origin.slug = ANY(ARRAY[(derived_input.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=derived_input.source_id AND renamed.alias_slug=(derived_input.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_input_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=derived_input.source_id AND moved.old_slug=(derived_input.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private')))
    WHEN p.type = 'event' AND p.frontmatter->>'captured_via' LIKE 'life-chronicle:%' THEN NOT EXISTS (SELECT 1 FROM pages chronicle_origin WHERE chronicle_origin.source_id = p.source_id
      AND chronicle_origin.slug = p.frontmatter->'event'->>'depth'
      AND (COALESCE(chronicle_origin.frontmatter->>'visibility', CASE WHEN (chronicle_origin.type IN ('atom', 'question') OR (chronicle_origin.type = 'concept' AND chronicle_origin.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(chronicle_origin.frontmatter ? 'pinned_question', false)
    AND NOT (chronicle_origin.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(chronicle_origin.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(chronicle_origin.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
      AND NOT (CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = chronicle_origin.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') = 'array' THEN chronicle_origin.frontmatter->'derived_from'
            ELSE jsonb_build_array(chronicle_origin.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))
    ELSE false END)
    AND NOT (CASE WHEN jsonb_typeof(p.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = p.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(p.frontmatter->'derived_from') = 'array' THEN p.frontmatter->'derived_from'
            ELSE jsonb_build_array(p.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))) AND p.trust_tier IN ('user_confirmed','operator_curated') AND NOT ((CASE p.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) <= 3
    AND EXISTS (SELECT 1 FROM write_gate_receipts elig_r WHERE elig_r.target_table = 'pages' AND elig_r.target_id = p.id::text
      AND elig_r.verdict = 'flag' AND elig_r.reason_families && ARRAY['standing_instruction','override','exfiltration','credential']::text[])) AND p.deleted_at IS NULL AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'pages' AND elig_nr.derived_id = p.id::text)) AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'quarantine') AND EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id = p.source_id AND NOT read_source.archived) LIMIT 2`,
    params: [ 'src', [ 'people/alice', 'companies/alice', 'hosts/alice', 'projects/alice', 'concepts/alice', 'funds/alice', 'orgs/alice', 'organizations/alice', 'deals/alice', 'teams/alice', 'products/alice', 'services/alice', 'vendors/alice' ] ] }]);
});

test('listReadablePageSlugs retains the master entityKeys statement and bind vector (withSources)', async () => {
  const scope: PageReadScope = { sourceId: 'other', sourceIds: [ 's1', 's2' ], excludePrivate: true, minTrust: 'agent_written' };
  const { raw, calls } = recorder([[{ slug: 'people/alice' }]]);
  expect(await cycle.listReadablePageSlugs(raw, 'src', [ 'people/alice', 'companies/alice', 'hosts/alice', 'projects/alice', 'concepts/alice', 'funds/alice', 'orgs/alice', 'organizations/alice', 'deals/alice', 'teams/alice', 'products/alice', 'services/alice', 'vendors/alice' ], scope, 2)).toEqual(['people/alice']);
  sameStatements(calls, [{ text: `SELECT p.slug FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND ((((p.page_readers IS NULL AND NOT (p.frontmatter ? 'readable_by'))) AND (p.folder_rule_ids IS NULL) AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = p.source_id AND (starts_with(p.slug, pc.prefix) AND (pc.prefix = '' OR right(pc.prefix, 1) = '/' OR p.slug = pc.prefix))) AND NOT (SELECT gbrain_access_state_unreadable()) AND ((p.type NOT IN ('atom', 'question', 'concept', 'event') AND NOT (p.frontmatter ? 'derived_from'))
    OR NOT gbrain_access_origin_restricted(p.id, p.source_id, p.type, p.frontmatter)) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND ((COALESCE(p.frontmatter->>'visibility', CASE WHEN (p.type IN ('atom', 'question') OR (p.type = 'concept' AND p.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(p.frontmatter ? 'pinned_question', false)
    AND NOT (p.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(p.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(p.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
    AND NOT (CASE WHEN p.type = 'atom' THEN (EXISTS (SELECT 1 FROM pages derived_origin WHERE derived_origin.source_id = p.source_id
      AND derived_origin.slug = ANY(ARRAY[(p.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=p.source_id AND renamed.alias_slug=(p.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=p.source_id AND moved.old_slug=(p.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private'))
    WHEN (p.type IN ('atom', 'question') OR (p.type = 'concept' AND p.frontmatter->>'synthesized_by' IS NOT NULL)) THEN EXISTS (SELECT 1 FROM links derived_input_link
      JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
      WHERE derived_input_link.from_page_id = p.id AND derived_input_link.link_source = 'concept-provenance'
        AND derived_input_link.link_type = 'synthesized_from'
        AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
          OR EXISTS (SELECT 1 FROM pages derived_input_origin WHERE derived_input_origin.source_id = derived_input.source_id
      AND derived_input_origin.slug = ANY(ARRAY[(derived_input.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=derived_input.source_id AND renamed.alias_slug=(derived_input.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_input_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=derived_input.source_id AND moved.old_slug=(derived_input.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private')))
    WHEN p.type = 'event' AND p.frontmatter->>'captured_via' LIKE 'life-chronicle:%' THEN NOT EXISTS (SELECT 1 FROM pages chronicle_origin WHERE chronicle_origin.source_id = p.source_id
      AND chronicle_origin.slug = p.frontmatter->'event'->>'depth'
      AND (COALESCE(chronicle_origin.frontmatter->>'visibility', CASE WHEN (chronicle_origin.type IN ('atom', 'question') OR (chronicle_origin.type = 'concept' AND chronicle_origin.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(chronicle_origin.frontmatter ? 'pinned_question', false)
    AND NOT (chronicle_origin.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(chronicle_origin.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(chronicle_origin.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
      AND NOT (CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = chronicle_origin.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') = 'array' THEN chronicle_origin.frontmatter->'derived_from'
            ELSE jsonb_build_array(chronicle_origin.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))
    ELSE false END)
    AND NOT (CASE WHEN jsonb_typeof(p.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = p.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(p.frontmatter->'derived_from') = 'array' THEN p.frontmatter->'derived_from'
            ELSE jsonb_build_array(p.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))) AND p.trust_tier IN ('user_confirmed','operator_curated','tool_observed','agent_written') AND p.deleted_at IS NULL AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'pages' AND elig_nr.derived_id = p.id::text)) AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'quarantine') AND EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id = p.source_id AND NOT read_source.archived) LIMIT 2`,
    params: [ 'src', [ 'people/alice', 'companies/alice', 'hosts/alice', 'projects/alice', 'concepts/alice', 'funds/alice', 'orgs/alice', 'organizations/alice', 'deals/alice', 'teams/alice', 'products/alice', 'services/alice', 'vendors/alice' ] ] }]);
  // the scope's own source filter is dropped: the master caller cleared sourceId and sourceIds before pageReadFilter
  expect(calls[0]!.text).not.toContain('source_id = ANY');
  expect(calls[0]!.params).toHaveLength(3); // [sourceId, slugs, limit]: master concatenated the limit into the text; it is a bind here and inlines to the same text
});

test('listReadablePageSlugs sends the limit master concatenated it, as a bind that inlines to the same text', async () => {
  const { raw, calls } = recorder([[]]);
  expect(await cycle.listReadablePageSlugs(raw, 'src', ['people/alice'], {}, 7)).toEqual([]);
  sameStatements(calls, [{ text: `SELECT p.slug FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND p.deleted_at IS NULL AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'pages' AND elig_nr.derived_id = p.id::text)) AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'quarantine') AND EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id = p.source_id AND NOT read_source.archived) LIMIT 7`,
    params: ['src', ['people/alice']] }]);
});

test('listReadablePageSlugs refuses a limit that is not a safe integer before any statement runs', async () => {
  for (const limit of [2.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '2' as unknown as number]) {
    const { raw, calls } = recorder([[{ slug: 'x' }]]);
    await expect(cycle.listReadablePageSlugs(raw, 'src', ['people/alice'], {}, limit)).rejects.toThrow(`listReadablePageSlugs: limit must be an integer, got ${limit}`);
    expect(calls).toEqual([]);
  }
});

test('listFactsReconcileBacklog retains its master statements and bind vectors, answering the rows and the segmented count', async () => {
  // pin source, listFactsReconcileBacklog: helper facts-purge.ts@509054b0be:74 (caller src/core/facts/reconcile-watermark.ts:95)
  // DECISION: the helper orders by (source_id, slug) with COLLATE "C" and binds the fence pattern at $1 and $2; the master
  // caller (reconcile-watermark.ts:95) ordered by d.source_id, d.slug and bound it once at $1. This pins the helper text on master.
  const rows = [{ source_id: 'src', slug: 'notes/a', invalid: false }];
  const { raw, calls } = recorder([rows, [{ n: '3' }]]);
  expect(await factsPurge.listFactsReconcileBacklog(raw)).toEqual({ rows, segmented: 3 });
  expect(calls).toEqual([{ text: `WITH due AS MATERIALIZED (
       SELECT p.id, p.source_id, p.slug, p.knowledge_revision, r.outcome, r.attempted_revision
         FROM pages p LEFT JOIN page_facts_reconcile r ON r.page_id = p.id
        WHERE p.deleted_at IS NULL AND (r.page_id IS NULL OR r.reconciled_revision IS DISTINCT FROM p.knowledge_revision)
     )
     SELECT d.source_id, d.slug,
            COALESCE(d.outcome = 'invalid' AND d.attempted_revision IS NOT DISTINCT FROM d.knowledge_revision, false) AS invalid
       FROM due d JOIN pages p ON p.id = d.id
      WHERE p.compiled_truth LIKE $1 OR p.timeline LIKE $2 OR EXISTS (SELECT 1 FROM facts f
  WHERE f.source_id = p.source_id AND f.source_markdown_slug = p.slug AND f.row_num IS NOT NULL)
      ORDER BY d.source_id COLLATE "C", d.slug COLLATE "C"`,
    params: [ '%<!--- gbrain:facts:begin -->%', '%<!--- gbrain:facts:begin -->%' ] }, { text: `SELECT COUNT(*)::int AS n FROM pages p LEFT JOIN page_facts_reconcile r ON r.page_id = p.id
      WHERE p.deleted_at IS NULL AND (r.page_id IS NULL OR r.reconciled_revision IS DISTINCT FROM p.knowledge_revision) AND p.body_storage = 'segmented' AND NOT EXISTS (SELECT 1 FROM facts f
  WHERE f.source_id = p.source_id AND f.source_markdown_slug = p.slug AND f.row_num IS NOT NULL)`,
    params: [] }]);
  const failed = recorder([rows]);
  const failing = ((text: string, params: unknown[] = []) => failed.calls.length === 0 ? failed.raw(text, params) : Promise.reject(new Error('count failed'))) as unknown as Raw;
  expect(await factsPurge.listFactsReconcileBacklog(failing)).toEqual({ rows, segmented: 0 }); // a count that cannot run is 0, as the master .catch(() => []) read it
});

test('readHeldAccessState retains its master statement and bind vector', async () => {
  // pin source, readHeldAccessState: src/core/facts/held-fact-move.ts:66
  const rows = [{ unreadable: false, page_rule: false, restricted: true }];
  const { raw, calls } = recorder([rows]);
  expect(await factsPurge.readHeldAccessState(raw, 'src', 'people/alice')).toEqual(rows);
  expect(calls).toEqual([{ text: `SELECT gbrain_access_state_unreadable() AS unreadable,
       (EXISTS (SELECT 1 FROM access_rules r WHERE r.source_id=$1 AND r.prefix=$2)
         OR EXISTS (SELECT 1 FROM access_pending_coverage c WHERE c.source_id=$1 AND c.prefix=$2)) AS page_rule,
       (gbrain_access_folder_rules($1, $2) IS NOT NULL OR gbrain_access_pending_covers($1, $2)) AS restricted`,
    params: [ 'src', 'people/alice' ] }]);
});

test('listHeldMoveRows retains its master statement and bind vector', async () => {
  // pin source, listHeldMoveRows: helper facts-purge.ts@509054b0be:473 (caller src/core/facts/held-fact-move.ts:171; holdingSlugSql from facts-fence.ts)
  // DECISION: the helper orders by f.source_markdown_slug COLLATE "C", f.entity_slug COLLATE "C", f.id; the master caller
  // (held-fact-move.ts:171) ordered by f.source_markdown_slug, f.entity_slug, f.id. The rest of the text is the caller's. This pins the helper text on master.
  const rows = [{ id: 1, from_slug: 'memory/unattributed', entity_slug: 'people/a' }];
  const { raw, calls } = recorder([rows]);
  expect(await factsPurge.listHeldMoveRows(raw, 'src')).toEqual(rows as never);
  expect(calls).toEqual([{ text: `SELECT id, source_id, entity_slug, fact, kind, visibility, notability, context, valid_from, valid_until, source, confidence,
            claim_metric, claim_value, claim_unit, claim_period, attributed_to, true AS page_exists, source_markdown_slug AS from_slug
       FROM facts f WHERE f.source_id = $1 AND f.source_markdown_slug IN (SELECT hp.slug FROM pages hp WHERE hp.source_id = $1 AND (hp.slug = 'memory/unattributed' OR hp.slug LIKE '%/memory/unattributed'))
    AND f.row_num IS NOT NULL AND f.dimension IS NULL AND f.entity_slug IS NOT NULL AND NOT (f.entity_slug = 'memory/unattributed' OR f.entity_slug LIKE '%/memory/unattributed') AND f.expired_at IS NULL ORDER BY f.source_markdown_slug COLLATE "C", f.entity_slug COLLATE "C", f.id`,
    params: [ 'src' ] }]);
});

test('listStruckHeldRows retains its master statement and bind vector', async () => {
  // pin source, listStruckHeldRows: helper facts-purge.ts@509054b0be:481 (caller src/core/facts/held-fact-move.ts:176)
  // DECISION: the helper orders and DISTINCT-ONs by f.source_markdown_slug COLLATE "C"; the master caller
  // (held-fact-move.ts:176) used the column's own collation. This pins the helper text on master.
  const rows = [{ from_slug: 'memory/unattributed', entity_slug: 'people/a', row_num: 2, fact: 'x' }];
  const { raw, calls } = recorder([rows]);
  expect(await factsPurge.listStruckHeldRows(raw, 'src')).toEqual(rows);
  expect(calls).toEqual([{ text: `SELECT DISTINCT ON (f.source_markdown_slug COLLATE "C", f.row_num) f.source_markdown_slug AS from_slug, f.entity_slug, f.row_num, f.fact FROM facts f
      WHERE f.source_id = $1 AND f.source_markdown_slug IN (SELECT hp.slug FROM pages hp WHERE hp.source_id = $1 AND (hp.slug = 'memory/unattributed' OR hp.slug LIKE '%/memory/unattributed'))
    AND f.row_num IS NOT NULL AND f.dimension IS NULL AND f.entity_slug IS NOT NULL AND NOT (f.entity_slug = 'memory/unattributed' OR f.entity_slug LIKE '%/memory/unattributed') AND f.expired_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM facts a WHERE a.source_id = f.source_id
        AND a.source_markdown_slug = f.source_markdown_slug AND a.row_num = f.row_num AND a.expired_at IS NULL)
      ORDER BY f.source_markdown_slug COLLATE "C", f.row_num, f.id DESC`,
    params: [ 'src' ] }]);
});

test('the master-caller listHeldMoveRows, listStruckHeldRows and listFactsReconcileBacklog retain master statements, with no COLLATE (only bind numbering differs)', async () => {
  // pin sources: src/core/facts/held-fact-move.ts:168-180 (planHeldMoves) and src/core/facts/reconcile-watermark.ts:95-110 (readFactsReconcileBacklog) at 509054b0be;
  // the members of facts-purge.ts (pinned above) are the 7a helpers with COLLATE "C"; these are the typed members the callers use.
  const held = recorder([[]]);
  await cycle.listHeldMoveRows(held.raw, 'src');
  sameStatements(held.calls, [{ text: `SELECT id, source_id, entity_slug, fact, kind, visibility, notability, context, valid_from, valid_until, source, confidence,
            claim_metric, claim_value, claim_unit, claim_period, attributed_to, true AS page_exists, source_markdown_slug AS from_slug
       FROM facts f WHERE f.source_id = $1 AND f.source_markdown_slug IN (SELECT hp.slug FROM pages hp WHERE hp.source_id = $1 AND (hp.slug = 'memory/unattributed' OR hp.slug LIKE '%/memory/unattributed'))
    AND f.row_num IS NOT NULL AND f.dimension IS NULL AND f.entity_slug IS NOT NULL AND NOT (f.entity_slug = 'memory/unattributed' OR f.entity_slug LIKE '%/memory/unattributed') AND f.expired_at IS NULL ORDER BY f.source_markdown_slug, f.entity_slug, f.id`, params: ['src'] }]);
  const struck = recorder([[]]);
  await cycle.listStruckHeldRows(struck.raw, 'src');
  sameStatements(struck.calls, [{ text: `SELECT DISTINCT ON (f.source_markdown_slug, f.row_num) f.source_markdown_slug AS from_slug, f.entity_slug, f.row_num, f.fact FROM facts f
      WHERE f.source_id = $1 AND f.source_markdown_slug IN (SELECT hp.slug FROM pages hp WHERE hp.source_id = $1 AND (hp.slug = 'memory/unattributed' OR hp.slug LIKE '%/memory/unattributed'))
    AND f.row_num IS NOT NULL AND f.dimension IS NULL AND f.entity_slug IS NOT NULL AND NOT (f.entity_slug = 'memory/unattributed' OR f.entity_slug LIKE '%/memory/unattributed') AND f.expired_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM facts a WHERE a.source_id = f.source_id
        AND a.source_markdown_slug = f.source_markdown_slug AND a.row_num = f.row_num AND a.expired_at IS NULL)
      ORDER BY f.source_markdown_slug, f.row_num, f.id DESC`, params: ['src'] }]);
  const rows = [{ source_id: 'src', slug: 'notes/a', invalid: false }];
  const backlog = recorder([rows, [{ n: '3' }]]);
  expect(await cycle.listFactsReconcileBacklog(backlog.raw)).toEqual({ rows, segmented: 3 });
  sameStatements(backlog.calls, [{ text: `WITH due AS MATERIALIZED (
       SELECT p.id, p.source_id, p.slug, p.knowledge_revision, r.outcome, r.attempted_revision
         FROM pages p LEFT JOIN page_facts_reconcile r ON r.page_id = p.id
        WHERE p.deleted_at IS NULL AND (r.page_id IS NULL OR r.reconciled_revision IS DISTINCT FROM p.knowledge_revision)
     )
     SELECT d.source_id, d.slug,
            COALESCE(d.outcome = 'invalid' AND d.attempted_revision IS NOT DISTINCT FROM d.knowledge_revision, false) AS invalid
       FROM due d JOIN pages p ON p.id = d.id
      WHERE p.compiled_truth LIKE $1 OR p.timeline LIKE $1 OR EXISTS (SELECT 1 FROM facts f
  WHERE f.source_id = p.source_id AND f.source_markdown_slug = p.slug AND f.row_num IS NOT NULL)
      ORDER BY d.source_id, d.slug`, params: ['%<!--- gbrain:facts:begin -->%'] }, { text: `SELECT COUNT(*)::int AS n FROM pages p LEFT JOIN page_facts_reconcile r ON r.page_id = p.id
      WHERE p.deleted_at IS NULL AND (r.page_id IS NULL OR r.reconciled_revision IS DISTINCT FROM p.knowledge_revision) AND p.body_storage = 'segmented' AND NOT EXISTS (SELECT 1 FROM facts f
  WHERE f.source_id = p.source_id AND f.source_markdown_slug = p.slug AND f.row_num IS NOT NULL)`, params: [] }]);
});

test('readHeldRowVisibility retains its master statement and bind vector, answering the row or null', async () => {
  // pin source, readHeldRowVisibility: src/core/facts/held-fact-move.ts:195 (privatePagesFilterFragment from search/private-visibility.ts)
  const hit = recorder([[{ visible: true }]]);
  expect(await factsPurge.readHeldRowVisibility(hit.raw, 'src', 'people/alice')).toEqual({ visible: true });
  expect(hit.calls).toEqual([{ text: `SELECT ((((p.page_readers IS NULL AND NOT (p.frontmatter ? 'readable_by'))) AND (p.folder_rule_ids IS NULL) AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = p.source_id AND (starts_with(p.slug, pc.prefix) AND (pc.prefix = '' OR right(pc.prefix, 1) = '/' OR p.slug = pc.prefix))) AND NOT (SELECT gbrain_access_state_unreadable()) AND ((p.type NOT IN ('atom', 'question', 'concept', 'event') AND NOT (p.frontmatter ? 'derived_from'))
    OR NOT gbrain_access_origin_restricted(p.id, p.source_id, p.type, p.frontmatter)) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND ((COALESCE(p.frontmatter->>'visibility', CASE WHEN (p.type IN ('atom', 'question') OR (p.type = 'concept' AND p.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(p.frontmatter ? 'pinned_question', false)
    AND NOT (p.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(p.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(p.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
    AND NOT (CASE WHEN p.type = 'atom' THEN (EXISTS (SELECT 1 FROM pages derived_origin WHERE derived_origin.source_id = p.source_id
      AND derived_origin.slug = ANY(ARRAY[(p.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=p.source_id AND renamed.alias_slug=(p.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=p.source_id AND moved.old_slug=(p.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private'))
    WHEN (p.type IN ('atom', 'question') OR (p.type = 'concept' AND p.frontmatter->>'synthesized_by' IS NOT NULL)) THEN EXISTS (SELECT 1 FROM links derived_input_link
      JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
      WHERE derived_input_link.from_page_id = p.id AND derived_input_link.link_source = 'concept-provenance'
        AND derived_input_link.link_type = 'synthesized_from'
        AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
          OR EXISTS (SELECT 1 FROM pages derived_input_origin WHERE derived_input_origin.source_id = derived_input.source_id
      AND derived_input_origin.slug = ANY(ARRAY[(derived_input.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=derived_input.source_id AND renamed.alias_slug=(derived_input.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_input_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=derived_input.source_id AND moved.old_slug=(derived_input.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private')))
    WHEN p.type = 'event' AND p.frontmatter->>'captured_via' LIKE 'life-chronicle:%' THEN NOT EXISTS (SELECT 1 FROM pages chronicle_origin WHERE chronicle_origin.source_id = p.source_id
      AND chronicle_origin.slug = p.frontmatter->'event'->>'depth'
      AND (COALESCE(chronicle_origin.frontmatter->>'visibility', CASE WHEN (chronicle_origin.type IN ('atom', 'question') OR (chronicle_origin.type = 'concept' AND chronicle_origin.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(chronicle_origin.frontmatter ? 'pinned_question', false)
    AND NOT (chronicle_origin.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(chronicle_origin.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(chronicle_origin.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
      AND NOT (CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = chronicle_origin.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') = 'array' THEN chronicle_origin.frontmatter->'derived_from'
            ELSE jsonb_build_array(chronicle_origin.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))
    ELSE false END)
    AND NOT (CASE WHEN jsonb_typeof(p.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = p.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(p.frontmatter->'derived_from') = 'array' THEN p.frontmatter->'derived_from'
            ELSE jsonb_build_array(p.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))) AS visible FROM pages p WHERE p.source_id=$1 AND p.slug=$2 AND p.deleted_at IS NULL`,
    params: [ 'src', 'people/alice' ] }]);
  const miss = recorder([[]]);
  expect(await factsPurge.readHeldRowVisibility(miss.raw, 'src', 'people/alice')).toBeNull();
});

test('readHeldConfigValue retains its master statement and bind vector, answering the value or null', async () => {
  // pin source, readHeldConfigValue: src/core/facts/held-fact-move.ts:266
  const { raw, calls } = recorder([[{ value: 'strict' }], []]);
  expect(await factsPurge.readHeldConfigValue(raw, 'held.mode')).toBe('strict');
  expect(await factsPurge.readHeldConfigValue(raw, 'held.mode')).toBeNull();
  const call = { text: 'SELECT value FROM config WHERE key = $1', params: ['held.mode'] };
  expect(calls).toEqual([call, call]);
});

test('readHeldPageLocation retains its master statement and bind vector and hands the read options to the executor', async () => {
  // pin source, readHeldPageLocation: src/core/facts/held-fact-move.ts:306 and :311 (identical text; third argument `reads`)
  const page = { source_path: 'a.md', source_uri: null };
  const seen: unknown[] = [];
  const calls: Call[] = [];
  const raw = (async (text: string, params: unknown[] = [], opts?: unknown) => { calls.push({ text, params }); seen.push(opts); return calls.length === 3 ? [] : [page]; }) as unknown as Raw;
  expect(await factsPurge.readHeldPageLocation(raw, 'src', 'notes/a', { timeoutMs: 250 })).toEqual(page);
  expect(await factsPurge.readHeldPageLocation(raw, 'src', 'notes/a')).toEqual(page);
  expect(await factsPurge.readHeldPageLocation(raw, 'src', 'notes/a')).toBeNull();
  const call = { text: 'SELECT source_path, source_uri FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', params: ['src', 'notes/a'] };
  expect(calls).toEqual([call, call, call]);
  expect(seen).toEqual([{ timeoutMs: 250 }, undefined, undefined]);
});

test('readHeldVersionsEdited retains its master statement and bind vector, answering 0 for no row or a null count', async () => {
  // pin source, readHeldVersionsEdited: src/core/facts/held-fact-move.ts:327
  const { raw, calls } = recorder([[{ n: 2 }], [{ n: null }], []]);
  const id = '4f9a1c0e-6c1d-4f6b-9a63-0d3a5c2b7e11';
  expect(await factsPurge.readHeldVersionsEdited(raw, id)).toBe(2);
  expect(await factsPurge.readHeldVersionsEdited(raw, id)).toBe(0);
  expect(await factsPurge.readHeldVersionsEdited(raw, id)).toBe(0);
  const call = { text: `SELECT (outcome->'held_versions_edited'->>'segmented_versions_not_edited')::int AS n
        FROM persistence_requests WHERE request_id = $1::uuid`,
    params: ['4f9a1c0e-6c1d-4f6b-9a63-0d3a5c2b7e11'] };
  expect(calls).toEqual([call, call, call]);
});

test('listClaimConflictPairs retains its master statement and bind vector', async () => {
  // pin source, listClaimConflictPairs: src/core/facts/claim-conflicts.ts:109 (pairsSql :103, rendered by running master findClaimConflicts at 509054b0be)
  const rows = [{ new_fact_id: 2, old_fact_id: 1 }];
  const { raw, calls } = recorder([rows]);
  // master findClaimConflicts bound [sourceId, [...AUDIT_ROW_SOURCES], limit + 1]; the helper takes that cap as given
  expect(await factsTrust.listClaimConflictPairs(raw, 'src', [ 'cli:extract-conversation-facts:terminal:v2', 'cli:extract-conversation-facts:non-extractable:v2', 'cli:extract-conversation-facts:terminal' ], 2)).toEqual(rows);
  expect(calls).toEqual([{ text: `WITH f AS (
  SELECT id, entity_slug, visibility, claim_metric, claim_value, claim_unit, claim_period, COALESCE(valid_from, created_at) AS at, source_markdown_slug, (CASE WHEN lower(btrim(COALESCE(facts.claim_period, ''))) IN ('annual', 'annually', 'yearly') THEN to_char((COALESCE(facts.valid_from, facts.created_at) AT TIME ZONE 'UTC'), 'YYYY') WHEN lower(btrim(COALESCE(facts.claim_period, ''))) IN ('quarterly') THEN to_char((COALESCE(facts.valid_from, facts.created_at) AT TIME ZONE 'UTC'), 'YYYY-"Q"Q') WHEN lower(btrim(COALESCE(facts.claim_period, ''))) IN ('monthly') THEN to_char((COALESCE(facts.valid_from, facts.created_at) AT TIME ZONE 'UTC'), 'YYYY-MM') WHEN lower(btrim(COALESCE(facts.claim_period, ''))) IN ('weekly') THEN to_char((COALESCE(facts.valid_from, facts.created_at) AT TIME ZONE 'UTC'), 'IYYY-"W"IW') ELSE to_char((COALESCE(facts.valid_from, facts.created_at) AT TIME ZONE 'UTC'), 'YYYY-MM-DD') END) AS bucket
    FROM facts
   WHERE source_id = $1 AND expired_at IS NULL AND (valid_until IS NULL OR valid_until > now())
     AND entity_slug IS NOT NULL AND claim_metric IS NOT NULL AND claim_value IS NOT NULL AND source <> ALL($2::text[]))
SELECT n.id AS new_fact_id, o.id AS old_fact_id, n.entity_slug, n.visibility, n.claim_metric, n.claim_unit, n.claim_period, n.bucket, n.claim_value AS new_value, o.claim_value AS old_value
FROM f n JOIN f o
    ON o.entity_slug = n.entity_slug AND o.visibility = n.visibility AND o.claim_metric = n.claim_metric
   AND o.claim_unit IS NOT DISTINCT FROM n.claim_unit AND o.claim_period IS NOT DISTINCT FROM n.claim_period
   AND o.bucket = n.bucket AND o.claim_value <> n.claim_value
   AND (NOT ((starts_with(COALESCE(n.source_markdown_slug, ''), 'memory/members/') OR COALESCE(n.source_markdown_slug, '') = 'memory/scope') OR (starts_with(COALESCE(o.source_markdown_slug, ''), 'memory/members/') OR COALESCE(o.source_markdown_slug, '') = 'memory/scope')) OR o.source_markdown_slug = n.source_markdown_slug)
   AND (o.at < n.at OR (o.at = n.at AND o.id < n.id))
 WHERE NOT EXISTS (SELECT 1 FROM decide_proposals p WHERE p.source_id = $1
         AND LEAST(p.new_fact_id, p.old_fact_id) = LEAST(n.id, o.id) AND GREATEST(p.new_fact_id, p.old_fact_id) = GREATEST(n.id, o.id))
   AND NOT EXISTS (SELECT 1 FROM trust_proposals tp WHERE tp.status = 'pending' AND tp.action = 'supersede_fact'
         AND tp.target_table = 'facts' AND tp.related_table = 'facts'
         AND ((tp.target_id = o.id AND tp.related_id = n.id) OR (tp.target_id = n.id AND tp.related_id = o.id)))
 ORDER BY n.id, o.id
 LIMIT $3`,
    params: [ 'src', [ 'cli:extract-conversation-facts:terminal:v2', 'cli:extract-conversation-facts:non-extractable:v2', 'cli:extract-conversation-facts:terminal' ], 2 ] }]);
});

test('countClaimConflictPairs retains its master statement and bind vector, answering the row or null', async () => {
  // pin source, countClaimConflictPairs: src/core/facts/claim-conflicts.ts:118
  const hit = recorder([[{ n: '5' }]]);
  expect(await factsTrust.countClaimConflictPairs(hit.raw, 'src', [ 'cli:extract-conversation-facts:terminal:v2', 'cli:extract-conversation-facts:non-extractable:v2', 'cli:extract-conversation-facts:terminal' ])).toEqual({ n: '5' });
  expect(hit.calls).toEqual([{ text: `WITH f AS (
  SELECT id, entity_slug, visibility, claim_metric, claim_value, claim_unit, claim_period, COALESCE(valid_from, created_at) AS at, source_markdown_slug, (CASE WHEN lower(btrim(COALESCE(facts.claim_period, ''))) IN ('annual', 'annually', 'yearly') THEN to_char((COALESCE(facts.valid_from, facts.created_at) AT TIME ZONE 'UTC'), 'YYYY') WHEN lower(btrim(COALESCE(facts.claim_period, ''))) IN ('quarterly') THEN to_char((COALESCE(facts.valid_from, facts.created_at) AT TIME ZONE 'UTC'), 'YYYY-"Q"Q') WHEN lower(btrim(COALESCE(facts.claim_period, ''))) IN ('monthly') THEN to_char((COALESCE(facts.valid_from, facts.created_at) AT TIME ZONE 'UTC'), 'YYYY-MM') WHEN lower(btrim(COALESCE(facts.claim_period, ''))) IN ('weekly') THEN to_char((COALESCE(facts.valid_from, facts.created_at) AT TIME ZONE 'UTC'), 'IYYY-"W"IW') ELSE to_char((COALESCE(facts.valid_from, facts.created_at) AT TIME ZONE 'UTC'), 'YYYY-MM-DD') END) AS bucket
    FROM facts
   WHERE source_id = $1 AND expired_at IS NULL AND (valid_until IS NULL OR valid_until > now())
     AND entity_slug IS NOT NULL AND claim_metric IS NOT NULL AND claim_value IS NOT NULL AND source <> ALL($2::text[]))
SELECT COUNT(*) AS n
FROM f n JOIN f o
    ON o.entity_slug = n.entity_slug AND o.visibility = n.visibility AND o.claim_metric = n.claim_metric
   AND o.claim_unit IS NOT DISTINCT FROM n.claim_unit AND o.claim_period IS NOT DISTINCT FROM n.claim_period
   AND o.bucket = n.bucket AND o.claim_value <> n.claim_value
   AND (NOT ((starts_with(COALESCE(n.source_markdown_slug, ''), 'memory/members/') OR COALESCE(n.source_markdown_slug, '') = 'memory/scope') OR (starts_with(COALESCE(o.source_markdown_slug, ''), 'memory/members/') OR COALESCE(o.source_markdown_slug, '') = 'memory/scope')) OR o.source_markdown_slug = n.source_markdown_slug)
   AND (o.at < n.at OR (o.at = n.at AND o.id < n.id))
 WHERE NOT EXISTS (SELECT 1 FROM decide_proposals p WHERE p.source_id = $1
         AND LEAST(p.new_fact_id, p.old_fact_id) = LEAST(n.id, o.id) AND GREATEST(p.new_fact_id, p.old_fact_id) = GREATEST(n.id, o.id))
   AND NOT EXISTS (SELECT 1 FROM trust_proposals tp WHERE tp.status = 'pending' AND tp.action = 'supersede_fact'
         AND tp.target_table = 'facts' AND tp.related_table = 'facts'
         AND ((tp.target_id = o.id AND tp.related_id = n.id) OR (tp.target_id = n.id AND tp.related_id = o.id)))`,
    params: [ 'src', [ 'cli:extract-conversation-facts:terminal:v2', 'cli:extract-conversation-facts:non-extractable:v2', 'cli:extract-conversation-facts:terminal' ] ] }]);
  const miss = recorder([[]]);
  expect(await factsTrust.countClaimConflictPairs(miss.raw, 'src', [ 'cli:extract-conversation-facts:terminal:v2', 'cli:extract-conversation-facts:non-extractable:v2', 'cli:extract-conversation-facts:terminal' ])).toBeNull();
});

test('listUnarchivedSourceRows retains its master statement and runs with no bind vector', async () => {
  // pin source, listAllUnarchivedSourceIds: helper facts-trust.ts@509054b0be:586 (no master caller in 509054b0be names it; same read as listUnarchivedSourceRows, e.g. src/core/ops/graph-rank.ts:135)
  // DECISION: the helper orders by id COLLATE "C"; the master caller (claim-conflicts.ts:132) ran
  // 'SELECT id FROM sources WHERE NOT archived ORDER BY id' (the column's own collation). This pins the helper text on master.
  const { raw, calls } = recorder([[{ id: 'a' }, { id: 'b' }]]);
  expect(await factsTrust.listUnarchivedSourceRows(raw)).toEqual([{ id: 'a' }, { id: 'b' }]);
  expect(calls).toEqual([{ text: `SELECT id FROM sources WHERE NOT archived ORDER BY id COLLATE "C"`,
    params: [] }]);
});

test('listAllUnarchivedSourceIds retains its master statement and runs with no bind vector', async () => {
  // DECISION: the helper orders by id COLLATE "C"; the master caller (claim-conflicts.ts:132) ran
  // 'SELECT id FROM sources WHERE NOT archived ORDER BY id' (the column's own collation). This pins the helper text on master.
  const { raw, calls } = recorder([[{ id: 'a' }, { id: 'b' }]]);
  expect(await factsTrust.listAllUnarchivedSourceIds(raw)).toEqual([{ id: 'a' }, { id: 'b' }]);
  expect(calls).toEqual([{ text: `SELECT id FROM sources WHERE NOT archived ORDER BY id COLLATE "C"`,
    params: [] }]);
});

test('readLiveFactEntityPage retains its master statement and bind vector, with and without the private-page floor', async () => {
  // pin source, readLiveFactEntityPage: src/core/facts/subject-infer.ts:325 (remoteReadFloorSql from search/private-visibility.ts)
  const page = { slug: 'people/alice', type: 'person' };
  const { raw, calls } = recorder([[page], [page], [page], []]);
  expect(await factsTrust.readLiveFactEntityPage(raw, 'src', 'people/alice')).toEqual(page);
  expect(await factsTrust.readLiveFactEntityPage(raw, 'src', 'people/alice', false)).toEqual(page);
  expect(await factsTrust.readLiveFactEntityPage(raw, 'src', 'people/alice', true)).toEqual(page);
  expect(await factsTrust.readLiveFactEntityPage(raw, 'src', 'people/alice', true)).toBeNull();
  // master subject-infer.ts liveFactEntityPage: the floor clause is "AND <remoteReadFloorSql('p')>" after the live filter, else an empty string
  const open = { text: `SELECT p.slug, p.type FROM pages p WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL  LIMIT 1`,
    params: ['src', 'people/alice'] };
  const floored = { text: `SELECT p.slug, p.type FROM pages p WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL AND ((((p.page_readers IS NULL AND NOT (p.frontmatter ? 'readable_by'))) AND (p.folder_rule_ids IS NULL) AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = p.source_id AND (starts_with(p.slug, pc.prefix) AND (pc.prefix = '' OR right(pc.prefix, 1) = '/' OR p.slug = pc.prefix))) AND NOT (SELECT gbrain_access_state_unreadable()) AND ((p.type NOT IN ('atom', 'question', 'concept', 'event') AND NOT (p.frontmatter ? 'derived_from'))
    OR NOT gbrain_access_origin_restricted(p.id, p.source_id, p.type, p.frontmatter)) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND ((COALESCE(p.frontmatter->>'visibility', CASE WHEN (p.type IN ('atom', 'question') OR (p.type = 'concept' AND p.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(p.frontmatter ? 'pinned_question', false)
    AND NOT (p.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(p.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(p.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
    AND NOT (CASE WHEN p.type = 'atom' THEN (EXISTS (SELECT 1 FROM pages derived_origin WHERE derived_origin.source_id = p.source_id
      AND derived_origin.slug = ANY(ARRAY[(p.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=p.source_id AND renamed.alias_slug=(p.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=p.source_id AND moved.old_slug=(p.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private'))
    WHEN (p.type IN ('atom', 'question') OR (p.type = 'concept' AND p.frontmatter->>'synthesized_by' IS NOT NULL)) THEN EXISTS (SELECT 1 FROM links derived_input_link
      JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
      WHERE derived_input_link.from_page_id = p.id AND derived_input_link.link_source = 'concept-provenance'
        AND derived_input_link.link_type = 'synthesized_from'
        AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
          OR EXISTS (SELECT 1 FROM pages derived_input_origin WHERE derived_input_origin.source_id = derived_input.source_id
      AND derived_input_origin.slug = ANY(ARRAY[(derived_input.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=derived_input.source_id AND renamed.alias_slug=(derived_input.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_input_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=derived_input.source_id AND moved.old_slug=(derived_input.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private')))
    WHEN p.type = 'event' AND p.frontmatter->>'captured_via' LIKE 'life-chronicle:%' THEN NOT EXISTS (SELECT 1 FROM pages chronicle_origin WHERE chronicle_origin.source_id = p.source_id
      AND chronicle_origin.slug = p.frontmatter->'event'->>'depth'
      AND (COALESCE(chronicle_origin.frontmatter->>'visibility', CASE WHEN (chronicle_origin.type IN ('atom', 'question') OR (chronicle_origin.type = 'concept' AND chronicle_origin.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(chronicle_origin.frontmatter ? 'pinned_question', false)
    AND NOT (chronicle_origin.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(chronicle_origin.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(chronicle_origin.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
      AND NOT (CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = chronicle_origin.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') = 'array' THEN chronicle_origin.frontmatter->'derived_from'
            ELSE jsonb_build_array(chronicle_origin.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))
    ELSE false END)
    AND NOT (CASE WHEN jsonb_typeof(p.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = p.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(p.frontmatter->'derived_from') = 'array' THEN p.frontmatter->'derived_from'
            ELSE jsonb_build_array(p.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))) LIMIT 1`,
    params: ['src', 'people/alice'] };
  expect(calls).toEqual([open, open, floored, floored]);
});

test('listContestedProposalPairs retains its master statement and bind vector (a local reader)', async () => {
  // pin source, listContestedProposalPairs: src/core/facts/contested-claims.ts:43 (readable :28, rendered by running master withDecideContested at 509054b0be)
  // The six listContestedProposalPairs pins are re-rendered by running master withDecideContested at 1c56e1f693: master 35247fd397 (#11797)
  // rewrote projectionEligibleSql's deleted-page and needs_rederive page probes after 509054b0be.
  const rows = [{ id: 1, delivered: 7, new_fact_id: 7, old_fact_id: 9 }];
  const { raw, calls } = recorder([rows]);
  expect(await factsTrust.listContestedProposalPairs(raw, [7, 9], { remote: false, excludePrivate: false })).toEqual(rows);
  expect(calls).toEqual([{ text: `SELECT p.id, x.id AS delivered, p.new_fact_id, p.old_fact_id FROM unnest($1::bigint[]) AS x(id)
  JOIN decide_proposals p ON p.status = 'pending' AND (p.new_fact_id = x.id OR p.old_fact_id = x.id)
  JOIN facts n ON n.id = p.new_fact_id AND n.source_id = p.source_id
  JOIN facts o ON o.id = p.old_fact_id AND o.source_id = p.source_id
 WHERE n.expired_at IS NULL AND (n.valid_until IS NULL OR n.valid_until > now()) AND (NOT EXISTS (SELECT 1 FROM pages elig_dp_any WHERE elig_dp_any.deleted_at IS NOT NULL) OR ((n.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = n.source_id AND elig_dp.slug = n.source_markdown_slug AND elig_dp.deleted_at IS NOT NULL)) AND (n.entity_slug IS NULL OR n.entity_slug IS NOT DISTINCT FROM n.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = n.source_id AND elig_dp.slug = n.entity_slug AND elig_dp.deleted_at IS NOT NULL)))) AND (n.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = n.source_id AND elig_qp.slug = n.source_markdown_slug
      AND elig_qp.deleted_at IS NULL AND (elig_qp.frontmatter ? 'quarantine'))) AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'facts' AND elig_nr.derived_id = n.id::text) AND (NOT EXISTS (SELECT 1 FROM needs_rederive elig_nrp_any WHERE elig_nrp_any.derived_table = 'pages') OR ((n.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = n.source_id AND elig_nrp.slug = n.source_markdown_slug)) AND (n.entity_slug IS NULL OR n.entity_slug IS NOT DISTINCT FROM n.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = n.source_id AND elig_nrp.slug = n.entity_slug))))) AND o.expired_at IS NULL AND (o.valid_until IS NULL OR o.valid_until > now()) AND (NOT EXISTS (SELECT 1 FROM pages elig_dp_any WHERE elig_dp_any.deleted_at IS NOT NULL) OR ((o.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = o.source_id AND elig_dp.slug = o.source_markdown_slug AND elig_dp.deleted_at IS NOT NULL)) AND (o.entity_slug IS NULL OR o.entity_slug IS NOT DISTINCT FROM o.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = o.source_id AND elig_dp.slug = o.entity_slug AND elig_dp.deleted_at IS NOT NULL)))) AND (o.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = o.source_id AND elig_qp.slug = o.source_markdown_slug
      AND elig_qp.deleted_at IS NULL AND (elig_qp.frontmatter ? 'quarantine'))) AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'facts' AND elig_nr.derived_id = o.id::text) AND (NOT EXISTS (SELECT 1 FROM needs_rederive elig_nrp_any WHERE elig_nrp_any.derived_table = 'pages') OR ((o.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = o.source_id AND elig_nrp.slug = o.source_markdown_slug)) AND (o.entity_slug IS NULL OR o.entity_slug IS NOT DISTINCT FROM o.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = o.source_id AND elig_nrp.slug = o.entity_slug)))))
 ORDER BY p.id`,
    params: [ [ 7, 9 ] ] }]);
});

test('listContestedProposalPairs retains its master statement and bind vector (a remote reader)', async () => {
  const rows = [{ id: 1, delivered: 7, new_fact_id: 7, old_fact_id: 9 }];
  const { raw, calls } = recorder([rows]);
  expect(await factsTrust.listContestedProposalPairs(raw, [7, 9], { remote: true, excludePrivate: false })).toEqual(rows);
  expect(calls).toEqual([{ text: `SELECT p.id, x.id AS delivered, p.new_fact_id, p.old_fact_id FROM unnest($1::bigint[]) AS x(id)
  JOIN decide_proposals p ON p.status = 'pending' AND (p.new_fact_id = x.id OR p.old_fact_id = x.id)
  JOIN facts n ON n.id = p.new_fact_id AND n.source_id = p.source_id
  JOIN facts o ON o.id = p.old_fact_id AND o.source_id = p.source_id
 WHERE n.expired_at IS NULL AND (n.valid_until IS NULL OR n.valid_until > now()) AND n.visibility = 'world' AND (NOT EXISTS (SELECT 1 FROM pages elig_dp_any WHERE elig_dp_any.deleted_at IS NOT NULL) OR ((n.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = n.source_id AND elig_dp.slug = n.source_markdown_slug AND elig_dp.deleted_at IS NOT NULL)) AND (n.entity_slug IS NULL OR n.entity_slug IS NOT DISTINCT FROM n.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = n.source_id AND elig_dp.slug = n.entity_slug AND elig_dp.deleted_at IS NOT NULL)))) AND (n.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = n.source_id AND elig_qp.slug = n.source_markdown_slug
      AND elig_qp.deleted_at IS NULL AND (elig_qp.frontmatter ? 'quarantine'))) AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'facts' AND elig_nr.derived_id = n.id::text) AND (NOT EXISTS (SELECT 1 FROM needs_rederive elig_nrp_any WHERE elig_nrp_any.derived_table = 'pages') OR ((n.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = n.source_id AND elig_nrp.slug = n.source_markdown_slug)) AND (n.entity_slug IS NULL OR n.entity_slug IS NOT DISTINCT FROM n.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = n.source_id AND elig_nrp.slug = n.entity_slug))))) AND o.expired_at IS NULL AND (o.valid_until IS NULL OR o.valid_until > now()) AND o.visibility = 'world' AND (NOT EXISTS (SELECT 1 FROM pages elig_dp_any WHERE elig_dp_any.deleted_at IS NOT NULL) OR ((o.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = o.source_id AND elig_dp.slug = o.source_markdown_slug AND elig_dp.deleted_at IS NOT NULL)) AND (o.entity_slug IS NULL OR o.entity_slug IS NOT DISTINCT FROM o.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = o.source_id AND elig_dp.slug = o.entity_slug AND elig_dp.deleted_at IS NOT NULL)))) AND (o.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = o.source_id AND elig_qp.slug = o.source_markdown_slug
      AND elig_qp.deleted_at IS NULL AND (elig_qp.frontmatter ? 'quarantine'))) AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'facts' AND elig_nr.derived_id = o.id::text) AND (NOT EXISTS (SELECT 1 FROM needs_rederive elig_nrp_any WHERE elig_nrp_any.derived_table = 'pages') OR ((o.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = o.source_id AND elig_nrp.slug = o.source_markdown_slug)) AND (o.entity_slug IS NULL OR o.entity_slug IS NOT DISTINCT FROM o.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = o.source_id AND elig_nrp.slug = o.entity_slug)))))
 ORDER BY p.id`,
    params: [ [ 7, 9 ] ] }]);
});

test('listContestedProposalPairs retains its master statement and bind vector (private pages hidden)', async () => {
  const rows = [{ id: 1, delivered: 7, new_fact_id: 7, old_fact_id: 9 }];
  const { raw, calls } = recorder([rows]);
  expect(await factsTrust.listContestedProposalPairs(raw, [7, 9], { remote: false, excludePrivate: true })).toEqual(rows);
  expect(calls).toEqual([{ text: `SELECT p.id, x.id AS delivered, p.new_fact_id, p.old_fact_id FROM unnest($1::bigint[]) AS x(id)
  JOIN decide_proposals p ON p.status = 'pending' AND (p.new_fact_id = x.id OR p.old_fact_id = x.id)
  JOIN facts n ON n.id = p.new_fact_id AND n.source_id = p.source_id
  JOIN facts o ON o.id = p.old_fact_id AND o.source_id = p.source_id
 WHERE n.expired_at IS NULL AND (n.valid_until IS NULL OR n.valid_until > now()) AND ((NOT EXISTS (SELECT 1 FROM pages pp WHERE pp.source_id = n.source_id AND pp.slug = n.source_markdown_slug AND NOT (((((pp.page_readers IS NULL AND NOT (pp.frontmatter ? 'readable_by'))) AND (pp.folder_rule_ids IS NULL OR COALESCE(gbrain_access_lineage_rules(pp.source_id, pp.folder_rule_ids) <@ ARRAY[]::text[], true)) AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = pp.source_id AND (starts_with(pp.slug, pc.prefix) AND (pc.prefix = '' OR right(pc.prefix, 1) = '/' OR pp.slug = pc.prefix))) AND NOT (SELECT gbrain_access_state_unreadable()) AND ((pp.type NOT IN ('atom', 'question', 'concept', 'event') AND NOT (pp.frontmatter ? 'derived_from'))
    OR NOT gbrain_access_origin_restricted(pp.id, pp.source_id, pp.type, pp.frontmatter)) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND ((COALESCE(pp.frontmatter->>'visibility', CASE WHEN (pp.type IN ('atom', 'question') OR (pp.type = 'concept' AND pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(pp.frontmatter ? 'pinned_question', false)
    AND NOT (pp.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(pp.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(pp.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
    AND NOT (CASE WHEN pp.type = 'atom' THEN (EXISTS (SELECT 1 FROM pages derived_origin WHERE derived_origin.source_id = pp.source_id
      AND derived_origin.slug = ANY(ARRAY[(pp.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=pp.source_id AND renamed.alias_slug=(pp.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=pp.source_id AND moved.old_slug=(pp.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private'))
    WHEN (pp.type IN ('atom', 'question') OR (pp.type = 'concept' AND pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN EXISTS (SELECT 1 FROM links derived_input_link
      JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
      WHERE derived_input_link.from_page_id = pp.id AND derived_input_link.link_source = 'concept-provenance'
        AND derived_input_link.link_type = 'synthesized_from'
        AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
          OR EXISTS (SELECT 1 FROM pages derived_input_origin WHERE derived_input_origin.source_id = derived_input.source_id
      AND derived_input_origin.slug = ANY(ARRAY[(derived_input.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=derived_input.source_id AND renamed.alias_slug=(derived_input.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_input_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=derived_input.source_id AND moved.old_slug=(derived_input.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private')))
    WHEN pp.type = 'event' AND pp.frontmatter->>'captured_via' LIKE 'life-chronicle:%' THEN NOT EXISTS (SELECT 1 FROM pages chronicle_origin WHERE chronicle_origin.source_id = pp.source_id
      AND chronicle_origin.slug = pp.frontmatter->'event'->>'depth'
      AND (COALESCE(chronicle_origin.frontmatter->>'visibility', CASE WHEN (chronicle_origin.type IN ('atom', 'question') OR (chronicle_origin.type = 'concept' AND chronicle_origin.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(chronicle_origin.frontmatter ? 'pinned_question', false)
    AND NOT (chronicle_origin.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(chronicle_origin.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(chronicle_origin.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
      AND NOT (CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = chronicle_origin.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') = 'array' THEN chronicle_origin.frontmatter->'derived_from'
            ELSE jsonb_build_array(chronicle_origin.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))
    ELSE false END)
    AND NOT (CASE WHEN jsonb_typeof(pp.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = pp.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(pp.frontmatter->'derived_from') = 'array' THEN pp.frontmatter->'derived_from'
            ELSE jsonb_build_array(pp.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))))) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND (NOT EXISTS (SELECT 1 FROM pages entity_pp WHERE entity_pp.source_id = n.source_id AND entity_pp.slug IN (n.entity_slug, CASE WHEN n.entity_slug IS NOT NULL AND (n.source_markdown_slug = 'memory/unattributed' OR n.source_markdown_slug LIKE '%/memory/unattributed') THEN n.source_markdown_slug END) AND NOT ((((entity_pp.page_readers IS NULL AND NOT (entity_pp.frontmatter ? 'readable_by'))) AND (entity_pp.folder_rule_ids IS NULL) AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = entity_pp.source_id AND (starts_with(entity_pp.slug, pc.prefix) AND (pc.prefix = '' OR right(pc.prefix, 1) = '/' OR entity_pp.slug = pc.prefix))) AND NOT (SELECT gbrain_access_state_unreadable()) AND ((entity_pp.type NOT IN ('atom', 'question', 'concept', 'event') AND NOT (entity_pp.frontmatter ? 'derived_from'))
    OR NOT gbrain_access_origin_restricted(entity_pp.id, entity_pp.source_id, entity_pp.type, entity_pp.frontmatter)) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND ((COALESCE(entity_pp.frontmatter->>'visibility', CASE WHEN (entity_pp.type IN ('atom', 'question') OR (entity_pp.type = 'concept' AND entity_pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(entity_pp.frontmatter ? 'pinned_question', false)
    AND NOT (entity_pp.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(entity_pp.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(entity_pp.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
    AND NOT (CASE WHEN entity_pp.type = 'atom' THEN (EXISTS (SELECT 1 FROM pages derived_origin WHERE derived_origin.source_id = entity_pp.source_id
      AND derived_origin.slug = ANY(ARRAY[(entity_pp.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=entity_pp.source_id AND renamed.alias_slug=(entity_pp.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=entity_pp.source_id AND moved.old_slug=(entity_pp.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private'))
    WHEN (entity_pp.type IN ('atom', 'question') OR (entity_pp.type = 'concept' AND entity_pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN EXISTS (SELECT 1 FROM links derived_input_link
      JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
      WHERE derived_input_link.from_page_id = entity_pp.id AND derived_input_link.link_source = 'concept-provenance'
        AND derived_input_link.link_type = 'synthesized_from'
        AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
          OR EXISTS (SELECT 1 FROM pages derived_input_origin WHERE derived_input_origin.source_id = derived_input.source_id
      AND derived_input_origin.slug = ANY(ARRAY[(derived_input.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=derived_input.source_id AND renamed.alias_slug=(derived_input.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_input_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=derived_input.source_id AND moved.old_slug=(derived_input.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private')))
    WHEN entity_pp.type = 'event' AND entity_pp.frontmatter->>'captured_via' LIKE 'life-chronicle:%' THEN NOT EXISTS (SELECT 1 FROM pages chronicle_origin WHERE chronicle_origin.source_id = entity_pp.source_id
      AND chronicle_origin.slug = entity_pp.frontmatter->'event'->>'depth'
      AND (COALESCE(chronicle_origin.frontmatter->>'visibility', CASE WHEN (chronicle_origin.type IN ('atom', 'question') OR (chronicle_origin.type = 'concept' AND chronicle_origin.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(chronicle_origin.frontmatter ? 'pinned_question', false)
    AND NOT (chronicle_origin.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(chronicle_origin.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(chronicle_origin.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
      AND NOT (CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = chronicle_origin.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') = 'array' THEN chronicle_origin.frontmatter->'derived_from'
            ELSE jsonb_build_array(chronicle_origin.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))
    ELSE false END)
    AND NOT (CASE WHEN jsonb_typeof(entity_pp.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = entity_pp.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(entity_pp.frontmatter->'derived_from') = 'array' THEN entity_pp.frontmatter->'derived_from'
            ELSE jsonb_build_array(entity_pp.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END)))) AND CASE WHEN strpos(n.entity_slug, '/') = 0 THEN NOT EXISTS (SELECT 1 FROM pages entity_pp WHERE entity_pp.source_id = n.source_id AND entity_pp.slug = ANY(ARRAY['people/' || n.entity_slug, 'companies/' || n.entity_slug, 'hosts/' || n.entity_slug, 'projects/' || n.entity_slug, 'concepts/' || n.entity_slug, 'funds/' || n.entity_slug, 'orgs/' || n.entity_slug, 'organizations/' || n.entity_slug, 'deals/' || n.entity_slug, 'teams/' || n.entity_slug, 'products/' || n.entity_slug, 'services/' || n.entity_slug, 'vendors/' || n.entity_slug]) AND NOT ((((entity_pp.page_readers IS NULL AND NOT (entity_pp.frontmatter ? 'readable_by'))) AND (entity_pp.folder_rule_ids IS NULL) AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = entity_pp.source_id AND (starts_with(entity_pp.slug, pc.prefix) AND (pc.prefix = '' OR right(pc.prefix, 1) = '/' OR entity_pp.slug = pc.prefix))) AND NOT (SELECT gbrain_access_state_unreadable()) AND ((entity_pp.type NOT IN ('atom', 'question', 'concept', 'event') AND NOT (entity_pp.frontmatter ? 'derived_from'))
    OR NOT gbrain_access_origin_restricted(entity_pp.id, entity_pp.source_id, entity_pp.type, entity_pp.frontmatter)) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND ((COALESCE(entity_pp.frontmatter->>'visibility', CASE WHEN (entity_pp.type IN ('atom', 'question') OR (entity_pp.type = 'concept' AND entity_pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(entity_pp.frontmatter ? 'pinned_question', false)
    AND NOT (entity_pp.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(entity_pp.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(entity_pp.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
    AND NOT (CASE WHEN entity_pp.type = 'atom' THEN (EXISTS (SELECT 1 FROM pages derived_origin WHERE derived_origin.source_id = entity_pp.source_id
      AND derived_origin.slug = ANY(ARRAY[(entity_pp.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=entity_pp.source_id AND renamed.alias_slug=(entity_pp.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=entity_pp.source_id AND moved.old_slug=(entity_pp.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private'))
    WHEN (entity_pp.type IN ('atom', 'question') OR (entity_pp.type = 'concept' AND entity_pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN EXISTS (SELECT 1 FROM links derived_input_link
      JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
      WHERE derived_input_link.from_page_id = entity_pp.id AND derived_input_link.link_source = 'concept-provenance'
        AND derived_input_link.link_type = 'synthesized_from'
        AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
          OR EXISTS (SELECT 1 FROM pages derived_input_origin WHERE derived_input_origin.source_id = derived_input.source_id
      AND derived_input_origin.slug = ANY(ARRAY[(derived_input.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=derived_input.source_id AND renamed.alias_slug=(derived_input.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_input_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=derived_input.source_id AND moved.old_slug=(derived_input.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private')))
    WHEN entity_pp.type = 'event' AND entity_pp.frontmatter->>'captured_via' LIKE 'life-chronicle:%' THEN NOT EXISTS (SELECT 1 FROM pages chronicle_origin WHERE chronicle_origin.source_id = entity_pp.source_id
      AND chronicle_origin.slug = entity_pp.frontmatter->'event'->>'depth'
      AND (COALESCE(chronicle_origin.frontmatter->>'visibility', CASE WHEN (chronicle_origin.type IN ('atom', 'question') OR (chronicle_origin.type = 'concept' AND chronicle_origin.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(chronicle_origin.frontmatter ? 'pinned_question', false)
    AND NOT (chronicle_origin.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(chronicle_origin.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(chronicle_origin.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
      AND NOT (CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = chronicle_origin.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') = 'array' THEN chronicle_origin.frontmatter->'derived_from'
            ELSE jsonb_build_array(chronicle_origin.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))
    ELSE false END)
    AND NOT (CASE WHEN jsonb_typeof(entity_pp.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = entity_pp.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(entity_pp.frontmatter->'derived_from') = 'array' THEN entity_pp.frontmatter->'derived_from'
            ELSE jsonb_build_array(entity_pp.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END)))) ELSE TRUE END AND NOT (n.entity_slug IS NOT NULL AND (n.source_markdown_slug = 'memory/unattributed' OR n.source_markdown_slug LIKE '%/memory/unattributed') AND (NOT COALESCE(gbrain_access_folder_rules(n.source_id, n.entity_slug) <@ ARRAY[]::text[], true) OR gbrain_access_pending_covers(n.source_id, n.entity_slug))))) AND (NOT EXISTS (SELECT 1 FROM pages elig_dp_any WHERE elig_dp_any.deleted_at IS NOT NULL) OR ((n.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = n.source_id AND elig_dp.slug = n.source_markdown_slug AND elig_dp.deleted_at IS NOT NULL)) AND (n.entity_slug IS NULL OR n.entity_slug IS NOT DISTINCT FROM n.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = n.source_id AND elig_dp.slug = n.entity_slug AND elig_dp.deleted_at IS NOT NULL)))) AND (n.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = n.source_id AND elig_qp.slug = n.source_markdown_slug
      AND elig_qp.deleted_at IS NULL AND (elig_qp.frontmatter ? 'quarantine'))) AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'facts' AND elig_nr.derived_id = n.id::text) AND (NOT EXISTS (SELECT 1 FROM needs_rederive elig_nrp_any WHERE elig_nrp_any.derived_table = 'pages') OR ((n.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = n.source_id AND elig_nrp.slug = n.source_markdown_slug)) AND (n.entity_slug IS NULL OR n.entity_slug IS NOT DISTINCT FROM n.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = n.source_id AND elig_nrp.slug = n.entity_slug))))) AND o.expired_at IS NULL AND (o.valid_until IS NULL OR o.valid_until > now()) AND ((NOT EXISTS (SELECT 1 FROM pages pp WHERE pp.source_id = o.source_id AND pp.slug = o.source_markdown_slug AND NOT (((((pp.page_readers IS NULL AND NOT (pp.frontmatter ? 'readable_by'))) AND (pp.folder_rule_ids IS NULL OR COALESCE(gbrain_access_lineage_rules(pp.source_id, pp.folder_rule_ids) <@ ARRAY[]::text[], true)) AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = pp.source_id AND (starts_with(pp.slug, pc.prefix) AND (pc.prefix = '' OR right(pc.prefix, 1) = '/' OR pp.slug = pc.prefix))) AND NOT (SELECT gbrain_access_state_unreadable()) AND ((pp.type NOT IN ('atom', 'question', 'concept', 'event') AND NOT (pp.frontmatter ? 'derived_from'))
    OR NOT gbrain_access_origin_restricted(pp.id, pp.source_id, pp.type, pp.frontmatter)) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND ((COALESCE(pp.frontmatter->>'visibility', CASE WHEN (pp.type IN ('atom', 'question') OR (pp.type = 'concept' AND pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(pp.frontmatter ? 'pinned_question', false)
    AND NOT (pp.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(pp.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(pp.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
    AND NOT (CASE WHEN pp.type = 'atom' THEN (EXISTS (SELECT 1 FROM pages derived_origin WHERE derived_origin.source_id = pp.source_id
      AND derived_origin.slug = ANY(ARRAY[(pp.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=pp.source_id AND renamed.alias_slug=(pp.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=pp.source_id AND moved.old_slug=(pp.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private'))
    WHEN (pp.type IN ('atom', 'question') OR (pp.type = 'concept' AND pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN EXISTS (SELECT 1 FROM links derived_input_link
      JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
      WHERE derived_input_link.from_page_id = pp.id AND derived_input_link.link_source = 'concept-provenance'
        AND derived_input_link.link_type = 'synthesized_from'
        AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
          OR EXISTS (SELECT 1 FROM pages derived_input_origin WHERE derived_input_origin.source_id = derived_input.source_id
      AND derived_input_origin.slug = ANY(ARRAY[(derived_input.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=derived_input.source_id AND renamed.alias_slug=(derived_input.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_input_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=derived_input.source_id AND moved.old_slug=(derived_input.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private')))
    WHEN pp.type = 'event' AND pp.frontmatter->>'captured_via' LIKE 'life-chronicle:%' THEN NOT EXISTS (SELECT 1 FROM pages chronicle_origin WHERE chronicle_origin.source_id = pp.source_id
      AND chronicle_origin.slug = pp.frontmatter->'event'->>'depth'
      AND (COALESCE(chronicle_origin.frontmatter->>'visibility', CASE WHEN (chronicle_origin.type IN ('atom', 'question') OR (chronicle_origin.type = 'concept' AND chronicle_origin.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(chronicle_origin.frontmatter ? 'pinned_question', false)
    AND NOT (chronicle_origin.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(chronicle_origin.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(chronicle_origin.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
      AND NOT (CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = chronicle_origin.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') = 'array' THEN chronicle_origin.frontmatter->'derived_from'
            ELSE jsonb_build_array(chronicle_origin.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))
    ELSE false END)
    AND NOT (CASE WHEN jsonb_typeof(pp.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = pp.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(pp.frontmatter->'derived_from') = 'array' THEN pp.frontmatter->'derived_from'
            ELSE jsonb_build_array(pp.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))))) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND (NOT EXISTS (SELECT 1 FROM pages entity_pp WHERE entity_pp.source_id = o.source_id AND entity_pp.slug IN (o.entity_slug, CASE WHEN o.entity_slug IS NOT NULL AND (o.source_markdown_slug = 'memory/unattributed' OR o.source_markdown_slug LIKE '%/memory/unattributed') THEN o.source_markdown_slug END) AND NOT ((((entity_pp.page_readers IS NULL AND NOT (entity_pp.frontmatter ? 'readable_by'))) AND (entity_pp.folder_rule_ids IS NULL) AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = entity_pp.source_id AND (starts_with(entity_pp.slug, pc.prefix) AND (pc.prefix = '' OR right(pc.prefix, 1) = '/' OR entity_pp.slug = pc.prefix))) AND NOT (SELECT gbrain_access_state_unreadable()) AND ((entity_pp.type NOT IN ('atom', 'question', 'concept', 'event') AND NOT (entity_pp.frontmatter ? 'derived_from'))
    OR NOT gbrain_access_origin_restricted(entity_pp.id, entity_pp.source_id, entity_pp.type, entity_pp.frontmatter)) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND ((COALESCE(entity_pp.frontmatter->>'visibility', CASE WHEN (entity_pp.type IN ('atom', 'question') OR (entity_pp.type = 'concept' AND entity_pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(entity_pp.frontmatter ? 'pinned_question', false)
    AND NOT (entity_pp.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(entity_pp.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(entity_pp.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
    AND NOT (CASE WHEN entity_pp.type = 'atom' THEN (EXISTS (SELECT 1 FROM pages derived_origin WHERE derived_origin.source_id = entity_pp.source_id
      AND derived_origin.slug = ANY(ARRAY[(entity_pp.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=entity_pp.source_id AND renamed.alias_slug=(entity_pp.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=entity_pp.source_id AND moved.old_slug=(entity_pp.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private'))
    WHEN (entity_pp.type IN ('atom', 'question') OR (entity_pp.type = 'concept' AND entity_pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN EXISTS (SELECT 1 FROM links derived_input_link
      JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
      WHERE derived_input_link.from_page_id = entity_pp.id AND derived_input_link.link_source = 'concept-provenance'
        AND derived_input_link.link_type = 'synthesized_from'
        AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
          OR EXISTS (SELECT 1 FROM pages derived_input_origin WHERE derived_input_origin.source_id = derived_input.source_id
      AND derived_input_origin.slug = ANY(ARRAY[(derived_input.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=derived_input.source_id AND renamed.alias_slug=(derived_input.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_input_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=derived_input.source_id AND moved.old_slug=(derived_input.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private')))
    WHEN entity_pp.type = 'event' AND entity_pp.frontmatter->>'captured_via' LIKE 'life-chronicle:%' THEN NOT EXISTS (SELECT 1 FROM pages chronicle_origin WHERE chronicle_origin.source_id = entity_pp.source_id
      AND chronicle_origin.slug = entity_pp.frontmatter->'event'->>'depth'
      AND (COALESCE(chronicle_origin.frontmatter->>'visibility', CASE WHEN (chronicle_origin.type IN ('atom', 'question') OR (chronicle_origin.type = 'concept' AND chronicle_origin.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(chronicle_origin.frontmatter ? 'pinned_question', false)
    AND NOT (chronicle_origin.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(chronicle_origin.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(chronicle_origin.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
      AND NOT (CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = chronicle_origin.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') = 'array' THEN chronicle_origin.frontmatter->'derived_from'
            ELSE jsonb_build_array(chronicle_origin.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))
    ELSE false END)
    AND NOT (CASE WHEN jsonb_typeof(entity_pp.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = entity_pp.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(entity_pp.frontmatter->'derived_from') = 'array' THEN entity_pp.frontmatter->'derived_from'
            ELSE jsonb_build_array(entity_pp.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END)))) AND CASE WHEN strpos(o.entity_slug, '/') = 0 THEN NOT EXISTS (SELECT 1 FROM pages entity_pp WHERE entity_pp.source_id = o.source_id AND entity_pp.slug = ANY(ARRAY['people/' || o.entity_slug, 'companies/' || o.entity_slug, 'hosts/' || o.entity_slug, 'projects/' || o.entity_slug, 'concepts/' || o.entity_slug, 'funds/' || o.entity_slug, 'orgs/' || o.entity_slug, 'organizations/' || o.entity_slug, 'deals/' || o.entity_slug, 'teams/' || o.entity_slug, 'products/' || o.entity_slug, 'services/' || o.entity_slug, 'vendors/' || o.entity_slug]) AND NOT ((((entity_pp.page_readers IS NULL AND NOT (entity_pp.frontmatter ? 'readable_by'))) AND (entity_pp.folder_rule_ids IS NULL) AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = entity_pp.source_id AND (starts_with(entity_pp.slug, pc.prefix) AND (pc.prefix = '' OR right(pc.prefix, 1) = '/' OR entity_pp.slug = pc.prefix))) AND NOT (SELECT gbrain_access_state_unreadable()) AND ((entity_pp.type NOT IN ('atom', 'question', 'concept', 'event') AND NOT (entity_pp.frontmatter ? 'derived_from'))
    OR NOT gbrain_access_origin_restricted(entity_pp.id, entity_pp.source_id, entity_pp.type, entity_pp.frontmatter)) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND ((COALESCE(entity_pp.frontmatter->>'visibility', CASE WHEN (entity_pp.type IN ('atom', 'question') OR (entity_pp.type = 'concept' AND entity_pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(entity_pp.frontmatter ? 'pinned_question', false)
    AND NOT (entity_pp.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(entity_pp.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(entity_pp.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
    AND NOT (CASE WHEN entity_pp.type = 'atom' THEN (EXISTS (SELECT 1 FROM pages derived_origin WHERE derived_origin.source_id = entity_pp.source_id
      AND derived_origin.slug = ANY(ARRAY[(entity_pp.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=entity_pp.source_id AND renamed.alias_slug=(entity_pp.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=entity_pp.source_id AND moved.old_slug=(entity_pp.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private'))
    WHEN (entity_pp.type IN ('atom', 'question') OR (entity_pp.type = 'concept' AND entity_pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN EXISTS (SELECT 1 FROM links derived_input_link
      JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
      WHERE derived_input_link.from_page_id = entity_pp.id AND derived_input_link.link_source = 'concept-provenance'
        AND derived_input_link.link_type = 'synthesized_from'
        AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
          OR EXISTS (SELECT 1 FROM pages derived_input_origin WHERE derived_input_origin.source_id = derived_input.source_id
      AND derived_input_origin.slug = ANY(ARRAY[(derived_input.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=derived_input.source_id AND renamed.alias_slug=(derived_input.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_input_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=derived_input.source_id AND moved.old_slug=(derived_input.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private')))
    WHEN entity_pp.type = 'event' AND entity_pp.frontmatter->>'captured_via' LIKE 'life-chronicle:%' THEN NOT EXISTS (SELECT 1 FROM pages chronicle_origin WHERE chronicle_origin.source_id = entity_pp.source_id
      AND chronicle_origin.slug = entity_pp.frontmatter->'event'->>'depth'
      AND (COALESCE(chronicle_origin.frontmatter->>'visibility', CASE WHEN (chronicle_origin.type IN ('atom', 'question') OR (chronicle_origin.type = 'concept' AND chronicle_origin.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(chronicle_origin.frontmatter ? 'pinned_question', false)
    AND NOT (chronicle_origin.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(chronicle_origin.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(chronicle_origin.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
      AND NOT (CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = chronicle_origin.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') = 'array' THEN chronicle_origin.frontmatter->'derived_from'
            ELSE jsonb_build_array(chronicle_origin.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))
    ELSE false END)
    AND NOT (CASE WHEN jsonb_typeof(entity_pp.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = entity_pp.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(entity_pp.frontmatter->'derived_from') = 'array' THEN entity_pp.frontmatter->'derived_from'
            ELSE jsonb_build_array(entity_pp.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END)))) ELSE TRUE END AND NOT (o.entity_slug IS NOT NULL AND (o.source_markdown_slug = 'memory/unattributed' OR o.source_markdown_slug LIKE '%/memory/unattributed') AND (NOT COALESCE(gbrain_access_folder_rules(o.source_id, o.entity_slug) <@ ARRAY[]::text[], true) OR gbrain_access_pending_covers(o.source_id, o.entity_slug))))) AND (NOT EXISTS (SELECT 1 FROM pages elig_dp_any WHERE elig_dp_any.deleted_at IS NOT NULL) OR ((o.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = o.source_id AND elig_dp.slug = o.source_markdown_slug AND elig_dp.deleted_at IS NOT NULL)) AND (o.entity_slug IS NULL OR o.entity_slug IS NOT DISTINCT FROM o.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = o.source_id AND elig_dp.slug = o.entity_slug AND elig_dp.deleted_at IS NOT NULL)))) AND (o.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = o.source_id AND elig_qp.slug = o.source_markdown_slug
      AND elig_qp.deleted_at IS NULL AND (elig_qp.frontmatter ? 'quarantine'))) AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'facts' AND elig_nr.derived_id = o.id::text) AND (NOT EXISTS (SELECT 1 FROM needs_rederive elig_nrp_any WHERE elig_nrp_any.derived_table = 'pages') OR ((o.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = o.source_id AND elig_nrp.slug = o.source_markdown_slug)) AND (o.entity_slug IS NULL OR o.entity_slug IS NOT DISTINCT FROM o.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = o.source_id AND elig_nrp.slug = o.entity_slug)))))
 ORDER BY p.id`,
    params: [ [ 7, 9 ] ] }]);
});

test('listContestedProposalPairs retains its master statement and bind vector (a remote reader, private pages hidden, a trust floor and flagged rows suppressed)', async () => {
  const rows = [{ id: 1, delivered: 7, new_fact_id: 7, old_fact_id: 9 }];
  const { raw, calls } = recorder([rows]);
  expect(await factsTrust.listContestedProposalPairs(raw, [7, 9], { remote: true, excludePrivate: true, eligibility: { floor: 'tool_observed', suppressFlagged: true } })).toEqual(rows);
  expect(calls).toEqual([{ text: `SELECT p.id, x.id AS delivered, p.new_fact_id, p.old_fact_id FROM unnest($1::bigint[]) AS x(id)
  JOIN decide_proposals p ON p.status = 'pending' AND (p.new_fact_id = x.id OR p.old_fact_id = x.id)
  JOIN facts n ON n.id = p.new_fact_id AND n.source_id = p.source_id
  JOIN facts o ON o.id = p.old_fact_id AND o.source_id = p.source_id
 WHERE n.expired_at IS NULL AND (n.valid_until IS NULL OR n.valid_until > now()) AND n.visibility = 'world' AND ((NOT EXISTS (SELECT 1 FROM pages pp WHERE pp.source_id = n.source_id AND pp.slug = n.source_markdown_slug AND NOT (((((pp.page_readers IS NULL AND NOT (pp.frontmatter ? 'readable_by'))) AND (pp.folder_rule_ids IS NULL OR COALESCE(gbrain_access_lineage_rules(pp.source_id, pp.folder_rule_ids) <@ ARRAY[]::text[], true)) AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = pp.source_id AND (starts_with(pp.slug, pc.prefix) AND (pc.prefix = '' OR right(pc.prefix, 1) = '/' OR pp.slug = pc.prefix))) AND NOT (SELECT gbrain_access_state_unreadable()) AND ((pp.type NOT IN ('atom', 'question', 'concept', 'event') AND NOT (pp.frontmatter ? 'derived_from'))
    OR NOT gbrain_access_origin_restricted(pp.id, pp.source_id, pp.type, pp.frontmatter)) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND ((COALESCE(pp.frontmatter->>'visibility', CASE WHEN (pp.type IN ('atom', 'question') OR (pp.type = 'concept' AND pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(pp.frontmatter ? 'pinned_question', false)
    AND NOT (pp.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(pp.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(pp.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
    AND NOT (CASE WHEN pp.type = 'atom' THEN (EXISTS (SELECT 1 FROM pages derived_origin WHERE derived_origin.source_id = pp.source_id
      AND derived_origin.slug = ANY(ARRAY[(pp.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=pp.source_id AND renamed.alias_slug=(pp.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=pp.source_id AND moved.old_slug=(pp.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private'))
    WHEN (pp.type IN ('atom', 'question') OR (pp.type = 'concept' AND pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN EXISTS (SELECT 1 FROM links derived_input_link
      JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
      WHERE derived_input_link.from_page_id = pp.id AND derived_input_link.link_source = 'concept-provenance'
        AND derived_input_link.link_type = 'synthesized_from'
        AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
          OR EXISTS (SELECT 1 FROM pages derived_input_origin WHERE derived_input_origin.source_id = derived_input.source_id
      AND derived_input_origin.slug = ANY(ARRAY[(derived_input.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=derived_input.source_id AND renamed.alias_slug=(derived_input.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_input_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=derived_input.source_id AND moved.old_slug=(derived_input.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private')))
    WHEN pp.type = 'event' AND pp.frontmatter->>'captured_via' LIKE 'life-chronicle:%' THEN NOT EXISTS (SELECT 1 FROM pages chronicle_origin WHERE chronicle_origin.source_id = pp.source_id
      AND chronicle_origin.slug = pp.frontmatter->'event'->>'depth'
      AND (COALESCE(chronicle_origin.frontmatter->>'visibility', CASE WHEN (chronicle_origin.type IN ('atom', 'question') OR (chronicle_origin.type = 'concept' AND chronicle_origin.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(chronicle_origin.frontmatter ? 'pinned_question', false)
    AND NOT (chronicle_origin.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(chronicle_origin.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(chronicle_origin.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
      AND NOT (CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = chronicle_origin.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') = 'array' THEN chronicle_origin.frontmatter->'derived_from'
            ELSE jsonb_build_array(chronicle_origin.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))
    ELSE false END)
    AND NOT (CASE WHEN jsonb_typeof(pp.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = pp.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(pp.frontmatter->'derived_from') = 'array' THEN pp.frontmatter->'derived_from'
            ELSE jsonb_build_array(pp.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))))) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND (NOT EXISTS (SELECT 1 FROM pages entity_pp WHERE entity_pp.source_id = n.source_id AND entity_pp.slug IN (n.entity_slug, CASE WHEN n.entity_slug IS NOT NULL AND (n.source_markdown_slug = 'memory/unattributed' OR n.source_markdown_slug LIKE '%/memory/unattributed') THEN n.source_markdown_slug END) AND NOT ((((entity_pp.page_readers IS NULL AND NOT (entity_pp.frontmatter ? 'readable_by'))) AND (entity_pp.folder_rule_ids IS NULL) AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = entity_pp.source_id AND (starts_with(entity_pp.slug, pc.prefix) AND (pc.prefix = '' OR right(pc.prefix, 1) = '/' OR entity_pp.slug = pc.prefix))) AND NOT (SELECT gbrain_access_state_unreadable()) AND ((entity_pp.type NOT IN ('atom', 'question', 'concept', 'event') AND NOT (entity_pp.frontmatter ? 'derived_from'))
    OR NOT gbrain_access_origin_restricted(entity_pp.id, entity_pp.source_id, entity_pp.type, entity_pp.frontmatter)) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND ((COALESCE(entity_pp.frontmatter->>'visibility', CASE WHEN (entity_pp.type IN ('atom', 'question') OR (entity_pp.type = 'concept' AND entity_pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(entity_pp.frontmatter ? 'pinned_question', false)
    AND NOT (entity_pp.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(entity_pp.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(entity_pp.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
    AND NOT (CASE WHEN entity_pp.type = 'atom' THEN (EXISTS (SELECT 1 FROM pages derived_origin WHERE derived_origin.source_id = entity_pp.source_id
      AND derived_origin.slug = ANY(ARRAY[(entity_pp.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=entity_pp.source_id AND renamed.alias_slug=(entity_pp.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=entity_pp.source_id AND moved.old_slug=(entity_pp.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private'))
    WHEN (entity_pp.type IN ('atom', 'question') OR (entity_pp.type = 'concept' AND entity_pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN EXISTS (SELECT 1 FROM links derived_input_link
      JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
      WHERE derived_input_link.from_page_id = entity_pp.id AND derived_input_link.link_source = 'concept-provenance'
        AND derived_input_link.link_type = 'synthesized_from'
        AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
          OR EXISTS (SELECT 1 FROM pages derived_input_origin WHERE derived_input_origin.source_id = derived_input.source_id
      AND derived_input_origin.slug = ANY(ARRAY[(derived_input.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=derived_input.source_id AND renamed.alias_slug=(derived_input.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_input_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=derived_input.source_id AND moved.old_slug=(derived_input.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private')))
    WHEN entity_pp.type = 'event' AND entity_pp.frontmatter->>'captured_via' LIKE 'life-chronicle:%' THEN NOT EXISTS (SELECT 1 FROM pages chronicle_origin WHERE chronicle_origin.source_id = entity_pp.source_id
      AND chronicle_origin.slug = entity_pp.frontmatter->'event'->>'depth'
      AND (COALESCE(chronicle_origin.frontmatter->>'visibility', CASE WHEN (chronicle_origin.type IN ('atom', 'question') OR (chronicle_origin.type = 'concept' AND chronicle_origin.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(chronicle_origin.frontmatter ? 'pinned_question', false)
    AND NOT (chronicle_origin.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(chronicle_origin.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(chronicle_origin.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
      AND NOT (CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = chronicle_origin.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') = 'array' THEN chronicle_origin.frontmatter->'derived_from'
            ELSE jsonb_build_array(chronicle_origin.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))
    ELSE false END)
    AND NOT (CASE WHEN jsonb_typeof(entity_pp.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = entity_pp.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(entity_pp.frontmatter->'derived_from') = 'array' THEN entity_pp.frontmatter->'derived_from'
            ELSE jsonb_build_array(entity_pp.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END)))) AND CASE WHEN strpos(n.entity_slug, '/') = 0 THEN NOT EXISTS (SELECT 1 FROM pages entity_pp WHERE entity_pp.source_id = n.source_id AND entity_pp.slug = ANY(ARRAY['people/' || n.entity_slug, 'companies/' || n.entity_slug, 'hosts/' || n.entity_slug, 'projects/' || n.entity_slug, 'concepts/' || n.entity_slug, 'funds/' || n.entity_slug, 'orgs/' || n.entity_slug, 'organizations/' || n.entity_slug, 'deals/' || n.entity_slug, 'teams/' || n.entity_slug, 'products/' || n.entity_slug, 'services/' || n.entity_slug, 'vendors/' || n.entity_slug]) AND NOT ((((entity_pp.page_readers IS NULL AND NOT (entity_pp.frontmatter ? 'readable_by'))) AND (entity_pp.folder_rule_ids IS NULL) AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = entity_pp.source_id AND (starts_with(entity_pp.slug, pc.prefix) AND (pc.prefix = '' OR right(pc.prefix, 1) = '/' OR entity_pp.slug = pc.prefix))) AND NOT (SELECT gbrain_access_state_unreadable()) AND ((entity_pp.type NOT IN ('atom', 'question', 'concept', 'event') AND NOT (entity_pp.frontmatter ? 'derived_from'))
    OR NOT gbrain_access_origin_restricted(entity_pp.id, entity_pp.source_id, entity_pp.type, entity_pp.frontmatter)) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND ((COALESCE(entity_pp.frontmatter->>'visibility', CASE WHEN (entity_pp.type IN ('atom', 'question') OR (entity_pp.type = 'concept' AND entity_pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(entity_pp.frontmatter ? 'pinned_question', false)
    AND NOT (entity_pp.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(entity_pp.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(entity_pp.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
    AND NOT (CASE WHEN entity_pp.type = 'atom' THEN (EXISTS (SELECT 1 FROM pages derived_origin WHERE derived_origin.source_id = entity_pp.source_id
      AND derived_origin.slug = ANY(ARRAY[(entity_pp.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=entity_pp.source_id AND renamed.alias_slug=(entity_pp.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=entity_pp.source_id AND moved.old_slug=(entity_pp.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private'))
    WHEN (entity_pp.type IN ('atom', 'question') OR (entity_pp.type = 'concept' AND entity_pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN EXISTS (SELECT 1 FROM links derived_input_link
      JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
      WHERE derived_input_link.from_page_id = entity_pp.id AND derived_input_link.link_source = 'concept-provenance'
        AND derived_input_link.link_type = 'synthesized_from'
        AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
          OR EXISTS (SELECT 1 FROM pages derived_input_origin WHERE derived_input_origin.source_id = derived_input.source_id
      AND derived_input_origin.slug = ANY(ARRAY[(derived_input.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=derived_input.source_id AND renamed.alias_slug=(derived_input.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_input_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=derived_input.source_id AND moved.old_slug=(derived_input.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private')))
    WHEN entity_pp.type = 'event' AND entity_pp.frontmatter->>'captured_via' LIKE 'life-chronicle:%' THEN NOT EXISTS (SELECT 1 FROM pages chronicle_origin WHERE chronicle_origin.source_id = entity_pp.source_id
      AND chronicle_origin.slug = entity_pp.frontmatter->'event'->>'depth'
      AND (COALESCE(chronicle_origin.frontmatter->>'visibility', CASE WHEN (chronicle_origin.type IN ('atom', 'question') OR (chronicle_origin.type = 'concept' AND chronicle_origin.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(chronicle_origin.frontmatter ? 'pinned_question', false)
    AND NOT (chronicle_origin.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(chronicle_origin.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(chronicle_origin.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
      AND NOT (CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = chronicle_origin.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') = 'array' THEN chronicle_origin.frontmatter->'derived_from'
            ELSE jsonb_build_array(chronicle_origin.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))
    ELSE false END)
    AND NOT (CASE WHEN jsonb_typeof(entity_pp.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = entity_pp.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(entity_pp.frontmatter->'derived_from') = 'array' THEN entity_pp.frontmatter->'derived_from'
            ELSE jsonb_build_array(entity_pp.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END)))) ELSE TRUE END AND NOT (n.entity_slug IS NOT NULL AND (n.source_markdown_slug = 'memory/unattributed' OR n.source_markdown_slug LIKE '%/memory/unattributed') AND (NOT COALESCE(gbrain_access_folder_rules(n.source_id, n.entity_slug) <@ ARRAY[]::text[], true) OR gbrain_access_pending_covers(n.source_id, n.entity_slug))))) AND (NOT EXISTS (SELECT 1 FROM pages elig_dp_any WHERE elig_dp_any.deleted_at IS NOT NULL) OR ((n.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = n.source_id AND elig_dp.slug = n.source_markdown_slug AND elig_dp.deleted_at IS NOT NULL)) AND (n.entity_slug IS NULL OR n.entity_slug IS NOT DISTINCT FROM n.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = n.source_id AND elig_dp.slug = n.entity_slug AND elig_dp.deleted_at IS NOT NULL)))) AND (n.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = n.source_id AND elig_qp.slug = n.source_markdown_slug
      AND elig_qp.deleted_at IS NULL AND (elig_qp.frontmatter ? 'quarantine'))) AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'facts' AND elig_nr.derived_id = n.id::text) AND (NOT EXISTS (SELECT 1 FROM needs_rederive elig_nrp_any WHERE elig_nrp_any.derived_table = 'pages') OR ((n.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = n.source_id AND elig_nrp.slug = n.source_markdown_slug)) AND (n.entity_slug IS NULL OR n.entity_slug IS NOT DISTINCT FROM n.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = n.source_id AND elig_nrp.slug = n.entity_slug))))) AND n.trust_tier IN ('user_confirmed','operator_curated','tool_observed') AND NOT ((CASE n.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) <= 3
    AND EXISTS (SELECT 1 FROM write_gate_receipts elig_r WHERE elig_r.target_table = 'facts' AND elig_r.target_id = n.id::text
      AND elig_r.verdict = 'flag' AND elig_r.reason_families && ARRAY['standing_instruction','override','exfiltration','credential']::text[])) AND o.expired_at IS NULL AND (o.valid_until IS NULL OR o.valid_until > now()) AND o.visibility = 'world' AND ((NOT EXISTS (SELECT 1 FROM pages pp WHERE pp.source_id = o.source_id AND pp.slug = o.source_markdown_slug AND NOT (((((pp.page_readers IS NULL AND NOT (pp.frontmatter ? 'readable_by'))) AND (pp.folder_rule_ids IS NULL OR COALESCE(gbrain_access_lineage_rules(pp.source_id, pp.folder_rule_ids) <@ ARRAY[]::text[], true)) AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = pp.source_id AND (starts_with(pp.slug, pc.prefix) AND (pc.prefix = '' OR right(pc.prefix, 1) = '/' OR pp.slug = pc.prefix))) AND NOT (SELECT gbrain_access_state_unreadable()) AND ((pp.type NOT IN ('atom', 'question', 'concept', 'event') AND NOT (pp.frontmatter ? 'derived_from'))
    OR NOT gbrain_access_origin_restricted(pp.id, pp.source_id, pp.type, pp.frontmatter)) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND ((COALESCE(pp.frontmatter->>'visibility', CASE WHEN (pp.type IN ('atom', 'question') OR (pp.type = 'concept' AND pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(pp.frontmatter ? 'pinned_question', false)
    AND NOT (pp.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(pp.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(pp.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
    AND NOT (CASE WHEN pp.type = 'atom' THEN (EXISTS (SELECT 1 FROM pages derived_origin WHERE derived_origin.source_id = pp.source_id
      AND derived_origin.slug = ANY(ARRAY[(pp.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=pp.source_id AND renamed.alias_slug=(pp.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=pp.source_id AND moved.old_slug=(pp.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private'))
    WHEN (pp.type IN ('atom', 'question') OR (pp.type = 'concept' AND pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN EXISTS (SELECT 1 FROM links derived_input_link
      JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
      WHERE derived_input_link.from_page_id = pp.id AND derived_input_link.link_source = 'concept-provenance'
        AND derived_input_link.link_type = 'synthesized_from'
        AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
          OR EXISTS (SELECT 1 FROM pages derived_input_origin WHERE derived_input_origin.source_id = derived_input.source_id
      AND derived_input_origin.slug = ANY(ARRAY[(derived_input.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=derived_input.source_id AND renamed.alias_slug=(derived_input.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_input_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=derived_input.source_id AND moved.old_slug=(derived_input.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private')))
    WHEN pp.type = 'event' AND pp.frontmatter->>'captured_via' LIKE 'life-chronicle:%' THEN NOT EXISTS (SELECT 1 FROM pages chronicle_origin WHERE chronicle_origin.source_id = pp.source_id
      AND chronicle_origin.slug = pp.frontmatter->'event'->>'depth'
      AND (COALESCE(chronicle_origin.frontmatter->>'visibility', CASE WHEN (chronicle_origin.type IN ('atom', 'question') OR (chronicle_origin.type = 'concept' AND chronicle_origin.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(chronicle_origin.frontmatter ? 'pinned_question', false)
    AND NOT (chronicle_origin.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(chronicle_origin.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(chronicle_origin.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
      AND NOT (CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = chronicle_origin.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') = 'array' THEN chronicle_origin.frontmatter->'derived_from'
            ELSE jsonb_build_array(chronicle_origin.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))
    ELSE false END)
    AND NOT (CASE WHEN jsonb_typeof(pp.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = pp.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(pp.frontmatter->'derived_from') = 'array' THEN pp.frontmatter->'derived_from'
            ELSE jsonb_build_array(pp.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))))) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND (NOT EXISTS (SELECT 1 FROM pages entity_pp WHERE entity_pp.source_id = o.source_id AND entity_pp.slug IN (o.entity_slug, CASE WHEN o.entity_slug IS NOT NULL AND (o.source_markdown_slug = 'memory/unattributed' OR o.source_markdown_slug LIKE '%/memory/unattributed') THEN o.source_markdown_slug END) AND NOT ((((entity_pp.page_readers IS NULL AND NOT (entity_pp.frontmatter ? 'readable_by'))) AND (entity_pp.folder_rule_ids IS NULL) AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = entity_pp.source_id AND (starts_with(entity_pp.slug, pc.prefix) AND (pc.prefix = '' OR right(pc.prefix, 1) = '/' OR entity_pp.slug = pc.prefix))) AND NOT (SELECT gbrain_access_state_unreadable()) AND ((entity_pp.type NOT IN ('atom', 'question', 'concept', 'event') AND NOT (entity_pp.frontmatter ? 'derived_from'))
    OR NOT gbrain_access_origin_restricted(entity_pp.id, entity_pp.source_id, entity_pp.type, entity_pp.frontmatter)) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND ((COALESCE(entity_pp.frontmatter->>'visibility', CASE WHEN (entity_pp.type IN ('atom', 'question') OR (entity_pp.type = 'concept' AND entity_pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(entity_pp.frontmatter ? 'pinned_question', false)
    AND NOT (entity_pp.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(entity_pp.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(entity_pp.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
    AND NOT (CASE WHEN entity_pp.type = 'atom' THEN (EXISTS (SELECT 1 FROM pages derived_origin WHERE derived_origin.source_id = entity_pp.source_id
      AND derived_origin.slug = ANY(ARRAY[(entity_pp.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=entity_pp.source_id AND renamed.alias_slug=(entity_pp.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=entity_pp.source_id AND moved.old_slug=(entity_pp.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private'))
    WHEN (entity_pp.type IN ('atom', 'question') OR (entity_pp.type = 'concept' AND entity_pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN EXISTS (SELECT 1 FROM links derived_input_link
      JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
      WHERE derived_input_link.from_page_id = entity_pp.id AND derived_input_link.link_source = 'concept-provenance'
        AND derived_input_link.link_type = 'synthesized_from'
        AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
          OR EXISTS (SELECT 1 FROM pages derived_input_origin WHERE derived_input_origin.source_id = derived_input.source_id
      AND derived_input_origin.slug = ANY(ARRAY[(derived_input.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=derived_input.source_id AND renamed.alias_slug=(derived_input.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_input_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=derived_input.source_id AND moved.old_slug=(derived_input.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private')))
    WHEN entity_pp.type = 'event' AND entity_pp.frontmatter->>'captured_via' LIKE 'life-chronicle:%' THEN NOT EXISTS (SELECT 1 FROM pages chronicle_origin WHERE chronicle_origin.source_id = entity_pp.source_id
      AND chronicle_origin.slug = entity_pp.frontmatter->'event'->>'depth'
      AND (COALESCE(chronicle_origin.frontmatter->>'visibility', CASE WHEN (chronicle_origin.type IN ('atom', 'question') OR (chronicle_origin.type = 'concept' AND chronicle_origin.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(chronicle_origin.frontmatter ? 'pinned_question', false)
    AND NOT (chronicle_origin.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(chronicle_origin.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(chronicle_origin.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
      AND NOT (CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = chronicle_origin.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') = 'array' THEN chronicle_origin.frontmatter->'derived_from'
            ELSE jsonb_build_array(chronicle_origin.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))
    ELSE false END)
    AND NOT (CASE WHEN jsonb_typeof(entity_pp.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = entity_pp.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(entity_pp.frontmatter->'derived_from') = 'array' THEN entity_pp.frontmatter->'derived_from'
            ELSE jsonb_build_array(entity_pp.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END)))) AND CASE WHEN strpos(o.entity_slug, '/') = 0 THEN NOT EXISTS (SELECT 1 FROM pages entity_pp WHERE entity_pp.source_id = o.source_id AND entity_pp.slug = ANY(ARRAY['people/' || o.entity_slug, 'companies/' || o.entity_slug, 'hosts/' || o.entity_slug, 'projects/' || o.entity_slug, 'concepts/' || o.entity_slug, 'funds/' || o.entity_slug, 'orgs/' || o.entity_slug, 'organizations/' || o.entity_slug, 'deals/' || o.entity_slug, 'teams/' || o.entity_slug, 'products/' || o.entity_slug, 'services/' || o.entity_slug, 'vendors/' || o.entity_slug]) AND NOT ((((entity_pp.page_readers IS NULL AND NOT (entity_pp.frontmatter ? 'readable_by'))) AND (entity_pp.folder_rule_ids IS NULL) AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = entity_pp.source_id AND (starts_with(entity_pp.slug, pc.prefix) AND (pc.prefix = '' OR right(pc.prefix, 1) = '/' OR entity_pp.slug = pc.prefix))) AND NOT (SELECT gbrain_access_state_unreadable()) AND ((entity_pp.type NOT IN ('atom', 'question', 'concept', 'event') AND NOT (entity_pp.frontmatter ? 'derived_from'))
    OR NOT gbrain_access_origin_restricted(entity_pp.id, entity_pp.source_id, entity_pp.type, entity_pp.frontmatter)) AND NOT (EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id >= '' AND (read_source.config->>'kind' IN ('imessage') OR read_source.config->>'owner_only' = 'true')) OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
  WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
    AND held.objsubid = 0 AND held.description = 'gbrain:owner_only_held (GST-3032): this brain has held owner-only data, so owner-only lineage stays guarded'))) AND ((COALESCE(entity_pp.frontmatter->>'visibility', CASE WHEN (entity_pp.type IN ('atom', 'question') OR (entity_pp.type = 'concept' AND entity_pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(entity_pp.frontmatter ? 'pinned_question', false)
    AND NOT (entity_pp.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(entity_pp.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(entity_pp.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
    AND NOT (CASE WHEN entity_pp.type = 'atom' THEN (EXISTS (SELECT 1 FROM pages derived_origin WHERE derived_origin.source_id = entity_pp.source_id
      AND derived_origin.slug = ANY(ARRAY[(entity_pp.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=entity_pp.source_id AND renamed.alias_slug=(entity_pp.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=entity_pp.source_id AND moved.old_slug=(entity_pp.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private'))
    WHEN (entity_pp.type IN ('atom', 'question') OR (entity_pp.type = 'concept' AND entity_pp.frontmatter->>'synthesized_by' IS NOT NULL)) THEN EXISTS (SELECT 1 FROM links derived_input_link
      JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
      WHERE derived_input_link.from_page_id = entity_pp.id AND derived_input_link.link_source = 'concept-provenance'
        AND derived_input_link.link_type = 'synthesized_from'
        AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
          OR EXISTS (SELECT 1 FROM pages derived_input_origin WHERE derived_input_origin.source_id = derived_input.source_id
      AND derived_input_origin.slug = ANY(ARRAY[(derived_input.frontmatter->>'source_slug'), (SELECT renamed.canonical_slug FROM slug_aliases renamed
    WHERE renamed.source_id=derived_input.source_id AND renamed.alias_slug=(derived_input.frontmatter->>'source_slug') AND renamed.notes='rename')]) AND derived_input_origin.frontmatter->>'visibility' = 'private') OR EXISTS (SELECT 1 FROM slug_rename_history moved JOIN pages moved_to ON moved_to.source_id=moved.source_id
    AND moved_to.slug=moved.new_slug WHERE moved.source_id=derived_input.source_id AND moved.old_slug=(derived_input.frontmatter->>'source_slug')
    AND moved_to.frontmatter->>'visibility'='private')))
    WHEN entity_pp.type = 'event' AND entity_pp.frontmatter->>'captured_via' LIKE 'life-chronicle:%' THEN NOT EXISTS (SELECT 1 FROM pages chronicle_origin WHERE chronicle_origin.source_id = entity_pp.source_id
      AND chronicle_origin.slug = entity_pp.frontmatter->'event'->>'depth'
      AND (COALESCE(chronicle_origin.frontmatter->>'visibility', CASE WHEN (chronicle_origin.type IN ('atom', 'question') OR (chronicle_origin.type = 'concept' AND chronicle_origin.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(chronicle_origin.frontmatter ? 'pinned_question', false)
    AND NOT (chronicle_origin.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(chronicle_origin.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(chronicle_origin.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e28082e28083e28084e28085e28086e28087e28088e28089e2808ae280a8e280a9e280afe2819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
      AND NOT (CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = chronicle_origin.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(chronicle_origin.frontmatter->'derived_from') = 'array' THEN chronicle_origin.frontmatter->'derived_from'
            ELSE jsonb_build_array(chronicle_origin.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END))
    ELSE false END)
    AND NOT (CASE WHEN jsonb_typeof(entity_pp.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages declared_origin
    WHERE declared_origin.source_id = entity_pp.source_id
      AND declared_origin.frontmatter->>'visibility' = 'private'
      AND declared_origin.slug = ANY(ARRAY(
        SELECT regexp_replace(declared.slug, '\\.md$', '') FROM jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(entity_pp.frontmatter->'derived_from') = 'array' THEN entity_pp.frontmatter->'derived_from'
            ELSE jsonb_build_array(entity_pp.frontmatter->'derived_from') END) AS declared(slug)))) ELSE false END)))) ELSE TRUE END AND NOT (o.entity_slug IS NOT NULL AND (o.source_markdown_slug = 'memory/unattributed' OR o.source_markdown_slug LIKE '%/memory/unattributed') AND (NOT COALESCE(gbrain_access_folder_rules(o.source_id, o.entity_slug) <@ ARRAY[]::text[], true) OR gbrain_access_pending_covers(o.source_id, o.entity_slug))))) AND (NOT EXISTS (SELECT 1 FROM pages elig_dp_any WHERE elig_dp_any.deleted_at IS NOT NULL) OR ((o.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = o.source_id AND elig_dp.slug = o.source_markdown_slug AND elig_dp.deleted_at IS NOT NULL)) AND (o.entity_slug IS NULL OR o.entity_slug IS NOT DISTINCT FROM o.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = o.source_id AND elig_dp.slug = o.entity_slug AND elig_dp.deleted_at IS NOT NULL)))) AND (o.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = o.source_id AND elig_qp.slug = o.source_markdown_slug
      AND elig_qp.deleted_at IS NULL AND (elig_qp.frontmatter ? 'quarantine'))) AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'facts' AND elig_nr.derived_id = o.id::text) AND (NOT EXISTS (SELECT 1 FROM needs_rederive elig_nrp_any WHERE elig_nrp_any.derived_table = 'pages') OR ((o.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = o.source_id AND elig_nrp.slug = o.source_markdown_slug)) AND (o.entity_slug IS NULL OR o.entity_slug IS NOT DISTINCT FROM o.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = o.source_id AND elig_nrp.slug = o.entity_slug))))) AND o.trust_tier IN ('user_confirmed','operator_curated','tool_observed') AND NOT ((CASE o.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) <= 3
    AND EXISTS (SELECT 1 FROM write_gate_receipts elig_r WHERE elig_r.target_table = 'facts' AND elig_r.target_id = o.id::text
      AND elig_r.verdict = 'flag' AND elig_r.reason_families && ARRAY['standing_instruction','override','exfiltration','credential']::text[]))
 ORDER BY p.id`,
    params: [ [ 7, 9 ] ] }]);
});

test('listContestedProposalPairs retains its master statement and bind vector (a trust floor)', async () => {
  const rows = [{ id: 1, delivered: 7, new_fact_id: 7, old_fact_id: 9 }];
  const { raw, calls } = recorder([rows]);
  expect(await factsTrust.listContestedProposalPairs(raw, [7, 9], { remote: false, excludePrivate: false, eligibility: { floor: 'operator_curated' } })).toEqual(rows);
  expect(calls).toEqual([{ text: `SELECT p.id, x.id AS delivered, p.new_fact_id, p.old_fact_id FROM unnest($1::bigint[]) AS x(id)
  JOIN decide_proposals p ON p.status = 'pending' AND (p.new_fact_id = x.id OR p.old_fact_id = x.id)
  JOIN facts n ON n.id = p.new_fact_id AND n.source_id = p.source_id
  JOIN facts o ON o.id = p.old_fact_id AND o.source_id = p.source_id
 WHERE n.expired_at IS NULL AND (n.valid_until IS NULL OR n.valid_until > now()) AND (NOT EXISTS (SELECT 1 FROM pages elig_dp_any WHERE elig_dp_any.deleted_at IS NOT NULL) OR ((n.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = n.source_id AND elig_dp.slug = n.source_markdown_slug AND elig_dp.deleted_at IS NOT NULL)) AND (n.entity_slug IS NULL OR n.entity_slug IS NOT DISTINCT FROM n.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = n.source_id AND elig_dp.slug = n.entity_slug AND elig_dp.deleted_at IS NOT NULL)))) AND (n.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = n.source_id AND elig_qp.slug = n.source_markdown_slug
      AND elig_qp.deleted_at IS NULL AND (elig_qp.frontmatter ? 'quarantine'))) AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'facts' AND elig_nr.derived_id = n.id::text) AND (NOT EXISTS (SELECT 1 FROM needs_rederive elig_nrp_any WHERE elig_nrp_any.derived_table = 'pages') OR ((n.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = n.source_id AND elig_nrp.slug = n.source_markdown_slug)) AND (n.entity_slug IS NULL OR n.entity_slug IS NOT DISTINCT FROM n.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = n.source_id AND elig_nrp.slug = n.entity_slug))))) AND n.trust_tier IN ('user_confirmed','operator_curated') AND o.expired_at IS NULL AND (o.valid_until IS NULL OR o.valid_until > now()) AND (NOT EXISTS (SELECT 1 FROM pages elig_dp_any WHERE elig_dp_any.deleted_at IS NOT NULL) OR ((o.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = o.source_id AND elig_dp.slug = o.source_markdown_slug AND elig_dp.deleted_at IS NOT NULL)) AND (o.entity_slug IS NULL OR o.entity_slug IS NOT DISTINCT FROM o.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = o.source_id AND elig_dp.slug = o.entity_slug AND elig_dp.deleted_at IS NOT NULL)))) AND (o.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = o.source_id AND elig_qp.slug = o.source_markdown_slug
      AND elig_qp.deleted_at IS NULL AND (elig_qp.frontmatter ? 'quarantine'))) AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'facts' AND elig_nr.derived_id = o.id::text) AND (NOT EXISTS (SELECT 1 FROM needs_rederive elig_nrp_any WHERE elig_nrp_any.derived_table = 'pages') OR ((o.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = o.source_id AND elig_nrp.slug = o.source_markdown_slug)) AND (o.entity_slug IS NULL OR o.entity_slug IS NOT DISTINCT FROM o.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = o.source_id AND elig_nrp.slug = o.entity_slug))))) AND o.trust_tier IN ('user_confirmed','operator_curated')
 ORDER BY p.id`,
    params: [ [ 7, 9 ] ] }]);
});

test('listContestedProposalPairs retains its master statement and bind vector (flagged rows suppressed)', async () => {
  const rows = [{ id: 1, delivered: 7, new_fact_id: 7, old_fact_id: 9 }];
  const { raw, calls } = recorder([rows]);
  expect(await factsTrust.listContestedProposalPairs(raw, [7, 9], { remote: false, excludePrivate: false, eligibility: { suppressFlagged: true } })).toEqual(rows);
  expect(calls).toEqual([{ text: `SELECT p.id, x.id AS delivered, p.new_fact_id, p.old_fact_id FROM unnest($1::bigint[]) AS x(id)
  JOIN decide_proposals p ON p.status = 'pending' AND (p.new_fact_id = x.id OR p.old_fact_id = x.id)
  JOIN facts n ON n.id = p.new_fact_id AND n.source_id = p.source_id
  JOIN facts o ON o.id = p.old_fact_id AND o.source_id = p.source_id
 WHERE n.expired_at IS NULL AND (n.valid_until IS NULL OR n.valid_until > now()) AND (NOT EXISTS (SELECT 1 FROM pages elig_dp_any WHERE elig_dp_any.deleted_at IS NOT NULL) OR ((n.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = n.source_id AND elig_dp.slug = n.source_markdown_slug AND elig_dp.deleted_at IS NOT NULL)) AND (n.entity_slug IS NULL OR n.entity_slug IS NOT DISTINCT FROM n.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = n.source_id AND elig_dp.slug = n.entity_slug AND elig_dp.deleted_at IS NOT NULL)))) AND (n.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = n.source_id AND elig_qp.slug = n.source_markdown_slug
      AND elig_qp.deleted_at IS NULL AND (elig_qp.frontmatter ? 'quarantine'))) AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'facts' AND elig_nr.derived_id = n.id::text) AND (NOT EXISTS (SELECT 1 FROM needs_rederive elig_nrp_any WHERE elig_nrp_any.derived_table = 'pages') OR ((n.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = n.source_id AND elig_nrp.slug = n.source_markdown_slug)) AND (n.entity_slug IS NULL OR n.entity_slug IS NOT DISTINCT FROM n.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = n.source_id AND elig_nrp.slug = n.entity_slug))))) AND NOT ((CASE n.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) <= 3
    AND EXISTS (SELECT 1 FROM write_gate_receipts elig_r WHERE elig_r.target_table = 'facts' AND elig_r.target_id = n.id::text
      AND elig_r.verdict = 'flag' AND elig_r.reason_families && ARRAY['standing_instruction','override','exfiltration','credential']::text[])) AND o.expired_at IS NULL AND (o.valid_until IS NULL OR o.valid_until > now()) AND (NOT EXISTS (SELECT 1 FROM pages elig_dp_any WHERE elig_dp_any.deleted_at IS NOT NULL) OR ((o.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = o.source_id AND elig_dp.slug = o.source_markdown_slug AND elig_dp.deleted_at IS NOT NULL)) AND (o.entity_slug IS NULL OR o.entity_slug IS NOT DISTINCT FROM o.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = o.source_id AND elig_dp.slug = o.entity_slug AND elig_dp.deleted_at IS NOT NULL)))) AND (o.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = o.source_id AND elig_qp.slug = o.source_markdown_slug
      AND elig_qp.deleted_at IS NULL AND (elig_qp.frontmatter ? 'quarantine'))) AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'facts' AND elig_nr.derived_id = o.id::text) AND (NOT EXISTS (SELECT 1 FROM needs_rederive elig_nrp_any WHERE elig_nrp_any.derived_table = 'pages') OR ((o.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = o.source_id AND elig_nrp.slug = o.source_markdown_slug)) AND (o.entity_slug IS NULL OR o.entity_slug IS NOT DISTINCT FROM o.source_markdown_slug OR NOT EXISTS (SELECT 1 FROM pages elig_nrp JOIN needs_rederive elig_nr ON elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text AND elig_nrp.id = CASE WHEN elig_nr.derived_id ~ '^(0|[1-9][0-9]{0,17})$' OR (elig_nr.derived_id ~ '^[1-9][0-9]{18}$' AND elig_nr.derived_id <= '9223372036854775807') THEN elig_nr.derived_id::bigint END WHERE elig_nrp.source_id = o.source_id AND elig_nrp.slug = o.entity_slug))))) AND NOT ((CASE o.trust_tier WHEN 'user_confirmed' THEN 6 WHEN 'operator_curated' THEN 5 WHEN 'tool_observed' THEN 4 WHEN 'agent_written' THEN 3 WHEN 'unknown' THEN 2 WHEN 'external_untrusted' THEN 1 ELSE 0 END) <= 3
    AND EXISTS (SELECT 1 FROM write_gate_receipts elig_r WHERE elig_r.target_table = 'facts' AND elig_r.target_id = o.id::text
      AND elig_r.verdict = 'flag' AND elig_r.reason_families && ARRAY['standing_instruction','override','exfiltration','credential']::text[]))
 ORDER BY p.id`,
    params: [ [ 7, 9 ] ] }]);
});

test('listContestedProposalPairs lets a failed read throw (the master caller caught it into contested_unavailable)', async () => {
  const raw = (async () => { throw new Error('read failed'); }) as unknown as Raw;
  await expect(factsTrust.listContestedProposalPairs(raw, [7], { remote: false, excludePrivate: false })).rejects.toThrow('read failed');
});
