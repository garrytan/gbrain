/**
 * Where a helper renders its binds through renderFragment (statements whose text changed only in `$n` numbering, or master's `source IN ($n, $m)` becoming `source = ANY($n::text[])` under the engine-sql guard), the comparison inlines each bound value first (test/helpers/part7b-74-same-statements.ts), as area 7375 did.
 */
import { expect, test } from 'bun:test';
import { sameStatements } from './helpers/part7b-74-same-statements.ts';
import * as a2 from '../src/core/engine-sql/part7b-74-a2.ts';
import * as doctorDerived from '../src/core/engine-sql/doctor-derived.ts';
import * as repairApplies from '../src/core/engine-sql/repair-applies.ts';
import { NOT_CONVERSATION_SLOT_SQL } from '../src/core/chronicle/ontology.ts';

/**
 * Master SQL pins for the 7b group a2 repair-preview members. Each text and bind vector below is what the caller ran through
 * `executeRaw` on master 509054b0be (captured by running the unmodified callers against a recording engine, never from these
 * helpers), so a helper that drifts from its caller's statement fails here.
 */
/** The three audit sources master's findDuplicateFacts bound as `$2` (AUDIT_ROW_SOURCES). */
const AUDIT_ROW_SOURCES_AS_BOUND = ['cli:extract-conversation-facts:terminal:v2', 'cli:extract-conversation-facts:non-extractable:v2', 'cli:extract-conversation-facts:terminal'];
type Call = { text: string; params: unknown[] };
type Raw = Parameters<typeof a2.listDuplicateFactRows>[0];
function recorder(rows: unknown[][] = []): { raw: Raw; calls: Call[] } {
  const calls: Call[] = [];
  const raw = (async (text: string, params: unknown[] = []) => { calls.push({ text, params }); return rows.shift() ?? []; }) as unknown as Raw;
  return { raw, calls };
}

test('listDuplicateFactRows keeps its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[]]);
  await a2.listDuplicateFactRows(raw, ['s1'], AUDIT_ROW_SOURCES_AS_BOUND);
  expect(calls).toEqual([{ text: `
    SELECT * FROM (
      SELECT f.id, f.source_id, f.visibility, gbrain_fact_fingerprint(f.fact) AS fp, f.fact, f.entity_slug, f.row_num, f.source_markdown_slug, f.created_at,
             COALESCE(f.attributed_to, '') AS speaker,
             (f.row_num IS NOT NULL AND f.source_markdown_slug IS NOT NULL AND COALESCE(f.source, '') NOT LIKE 'cli:%') AS fenced,
             count(*) OVER (PARTITION BY f.source_id, f.visibility, COALESCE(f.attributed_to, ''), gbrain_fact_fingerprint(f.fact)) AS n
        FROM facts f
       WHERE f.source_id = ANY($1::text[]) AND f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())
         AND f.superseded_by IS NULL AND COALESCE(f.source, '') <> ALL($2::text[])
    ) d WHERE d.n > 1
    ORDER BY d.source_id, d.visibility, d.fp, d.speaker, d.fenced DESC, d.created_at, d.id`, params: [['s1'], AUDIT_ROW_SOURCES_AS_BOUND] }]);
});

test('listExtractorFactsForClassification keeps its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[]]);
  await a2.listExtractorFactsForClassification(raw, ['s1'], 'p/a');
  sameStatements(calls, [{ text: `
    WITH cand AS MATERIALIZED (
      SELECT f.id, f.source_id, f.source_markdown_slug AS slug, f.fact, f.visibility, f.entity_slug, f.expired_at AS expired,
             f.superseded_by IS NOT NULL AS superseded, gbrain_fact_fingerprint(f.fact) AS fingerprint,
             gbrain_fact_fingerprint_v1(f.fact) AS fingerprint_v1
        FROM facts f
       WHERE f.source_id=ANY($1::text[]) AND f.source LIKE 'cli:extract-conversation-facts%'
         AND f.expired_at IS NOT NULL AND f.row_num IS NULL AND f.source_markdown_slug IS NOT NULL
         AND COALESCE(f.context, '') NOT LIKE '%retired: conversation-labels%'
         AND ($2::text IS NULL OR f.source_markdown_slug=$2::text)
    ), receipts AS (
      SELECT DISTINCT ON (r.source_id, r.slug, r.completed_at) r.source_id, r.slug, r.completed_at,
             r.request_id::text AS request_id, r.consumer_version
        FROM persistence_requests r
        JOIN (SELECT DISTINCT source_id, slug, expired FROM cand) k
          ON k.source_id=r.source_id AND k.slug=r.slug AND k.expired=r.completed_at
       WHERE r.state='committed'
       ORDER BY r.source_id, r.slug, r.completed_at, r.sequence
    ), fenced AS (
      SELECT DISTINCT g.source_id, g.source_markdown_slug AS slug FROM facts g
        JOIN (SELECT DISTINCT source_id, slug FROM cand) k ON k.source_id=g.source_id AND k.slug=g.source_markdown_slug
       WHERE COALESCE(g.source,'') NOT LIKE 'cli:extract-conversation-facts%'
    )
    SELECT c.id, c.source_id, c.slug, c.fact, c.visibility, c.entity_slug, c.superseded, c.fingerprint,
           to_char(c.expired AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expired_at,
           p.id AS page_id, p.deleted_at IS NOT NULL AS page_deleted,
           (EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=c.source_id AND w.visibility=c.visibility
             AND w.fact_hash=c.fingerprint AND (w.subject='*' OR w.subject=c.entity_slug))
            OR EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=c.source_id AND w.visibility=c.visibility
             AND w.fact_hash=c.fingerprint_v1 AND (w.subject='*' OR w.subject=c.entity_slug))) AS withdrawn,
           EXISTS (SELECT 1 FROM facts a WHERE a.source_id=c.source_id AND a.visibility=c.visibility
             AND gbrain_fact_fingerprint(a.fact)=c.fingerprint AND a.source_markdown_slug=c.slug AND a.expired_at IS NULL
             AND a.entity_slug IS NOT DISTINCT FROM c.entity_slug) AS active_duplicate,
           fenced.slug IS NOT NULL AS fence_history,
           r.request_id AS receipt, r.consumer_version AS receipt_consumer
      FROM cand c
      LEFT JOIN pages p ON p.source_id=c.source_id AND p.slug=c.slug
      LEFT JOIN receipts r ON r.source_id=c.source_id AND r.slug=c.slug AND r.completed_at=c.expired
      LEFT JOIN fenced ON fenced.source_id=c.source_id AND fenced.slug=c.slug
     ORDER BY c.source_id, c.slug, c.id`, params: [['s1'], 'p/a'] }]);
});

test('listUnwithdrawnFacts keeps its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[]]);
  await a2.listUnwithdrawnFacts(raw, ['s1'], 'p/a', 'fact_fence');
  sameStatements(calls, [{ text: `
    WITH retired AS (
      SELECT DISTINCT ON ((i.preimage->>'id')::bigint) (i.preimage->>'id')::bigint AS fact_id, g.id AS generation_id, g.generation, g.source_id,
             substr(g.owner_key, 6) AS slug, to_char(g.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS retired_at, i.preimage
        FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id
       WHERE g.kind = $3 AND g.source_id = ANY($1::text[]) AND g.state <> 'held' AND i.action = 'retired' AND left(g.owner_key, 5) = 'page:'
         AND jsonb_typeof(i.preimage) = 'object' AND i.preimage ? 'id' AND i.preimage->>'expired_at' IS NULL AND i.preimage->>'row_num' IS NOT NULL
         AND ($2::text IS NULL OR g.owner_key = 'page:' || $2::text)
       ORDER BY (i.preimage->>'id')::bigint, g.id DESC
    )
    SELECT f.id, r.source_id, r.slug, f.fact, f.visibility, f.entity_slug, f.attributed_to, f.superseded_by IS NOT NULL AS superseded, r.generation_id, r.generation,
           r.retired_at, to_char(f.expired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expired_at, r.preimage, fp.fp AS fingerprint,
           p.id AS page_id, p.deleted_at IS NOT NULL AS page_deleted, p.version_history_gap_at IS NOT NULL AS history_gap,
           (EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility AND (CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN w.subject = f.source_markdown_slug
    ELSE (w.subject = '*' OR w.subject = COALESCE(f.entity_slug, '*') OR (COALESCE(strpos(f.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page
    WHERE unbacked_page.source_id = f.source_id AND unbacked_page.slug = f.entity_slug AND unbacked_page.deleted_at IS NULL), false) AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') OR COALESCE(f.source_markdown_slug, '') = 'memory/scope') AND w.subject = f.source_markdown_slug)) END) AND w.fact_hash = fp.fp) OR EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility AND (CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN w.subject = f.source_markdown_slug
    ELSE (w.subject = '*' OR w.subject = COALESCE(f.entity_slug, '*') OR (COALESCE(strpos(f.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page
    WHERE unbacked_page.source_id = f.source_id AND unbacked_page.slug = f.entity_slug AND unbacked_page.deleted_at IS NULL), false) AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') OR COALESCE(f.source_markdown_slug, '') = 'memory/scope') AND w.subject = f.source_markdown_slug)) END) AND w.fact_hash = fp.fp_v1)) AS withdrawn,
           EXISTS (SELECT 1 FROM facts a WHERE a.source_id = f.source_id AND a.source_markdown_slug = r.slug
             AND a.expired_at IS NULL AND (a.valid_until IS NULL OR a.valid_until > now())
             AND gbrain_fact_fingerprint(a.fact) = fp.fp AND a.entity_slug IS NOT DISTINCT FROM f.entity_slug
             AND (a.attributed_to IS NULL OR f.attributed_to IS NULL OR a.attributed_to = f.attributed_to)) AS active_duplicate
      FROM retired r
      JOIN facts f ON f.id = r.fact_id AND f.source_id = r.source_id
      CROSS JOIN LATERAL (SELECT gbrain_fact_fingerprint(f.fact) AS fp, gbrain_fact_fingerprint_v1(f.fact) AS fp_v1 OFFSET 0) fp
      LEFT JOIN pages p ON p.source_id = r.source_id AND p.slug = r.slug
     WHERE f.expired_at IS NOT NULL AND f.row_num IS NULL AND f.fact = r.preimage->>'fact' AND f.visibility = r.preimage->>'visibility'
       AND COALESCE(f.source, '') NOT LIKE 'cli:extract-conversation-facts%'
     ORDER BY r.source_id, r.slug, f.id`, params: [['s1'], 'p/a', 'fact_fence'] }]);
});

test('listFactsOnValidDay keeps its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[]]);
  await a2.listFactsOnValidDay(raw, 's1', '2026-01-02');
  expect(calls).toEqual([{ text: `SELECT f.id, f.entity_slug, f.fact, f.row_num, f.source_markdown_slug, f.valid_from::text AS valid_from,
        to_char(f.valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS valid_until_day
      FROM facts f WHERE f.source_id = $1 AND f.expired_at IS NULL AND (f.valid_from AT TIME ZONE 'UTC')::date = $2::date ORDER BY f.id`, params: ['s1', '2026-01-02'] }]);
});

test('readLivePageByPath keeps its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[]]);
  await a2.readLivePageByPath(raw, 's1', 'notes/a.md');
  expect(calls).toEqual([{ text: `SELECT id, slug FROM pages WHERE source_id = $1 AND source_path = $2 AND deleted_at IS NULL ORDER BY id LIMIT 1`, params: ['s1', 'notes/a.md'] }]);
});

test('readFactRestorePage keeps its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[]]);
  await a2.readFactRestorePage(raw, 's1', 'notes/a');
  expect(calls).toEqual([{ text: `SELECT p.id, p.compiled_truth, (SELECT MAX(row_num) FROM facts WHERE source_id=$1 AND source_markdown_slug=$2) AS max_row
       FROM pages p WHERE p.source_id=$1 AND p.slug=$2 AND p.deleted_at IS NULL`, params: ['s1', 'notes/a'] }]);
});

test('hasDatabaseOnlyClaim keeps its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[]]);
  await repairApplies.hasDatabaseOnlyClaim(raw, 's1', 'people/a', 'a claim');
  expect(calls).toEqual([{ text: `SELECT id FROM facts WHERE source_id = $1 AND entity_slug = $2 AND row_num IS NULL AND fact = $3 LIMIT 1`, params: ['s1', 'people/a', 'a claim'] }]);
});

test('readSourceCloneRow keeps its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[]]);
  await repairApplies.readSourceCloneRow(raw, 's1');
  expect(calls).toEqual([{ text: `SELECT local_path, config FROM sources WHERE id = $1`, params: ['s1'] }]);
});

test('listLiveDuplicateRows keeps its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[]]);
  await repairApplies.listLiveDuplicateRows(raw, 's1', [1, 2], 'world', 'fp');
  expect(calls).toEqual([{ text: `SELECT id, entity_slug, row_num, source_markdown_slug FROM facts
      WHERE source_id=$1 AND id=ANY($2::bigint[]) AND visibility=$3 AND gbrain_fact_fingerprint(fact)=$4
        AND expired_at IS NULL AND (valid_until IS NULL OR valid_until > now()) AND superseded_by IS NULL`, params: ['s1', [1, 2], 'world', 'fp'] }]);
});

test('listCommittedRestorePages keeps its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[]]);
  await repairApplies.listCommittedRestorePages(raw, ['s1'], ['notes/a'], 'hash', ['00000000-0000-0000-0000-000000000001']);
  expect(calls).toEqual([{ text: `SELECT DISTINCT source_id, slug FROM persistence_requests
    WHERE state='committed' AND operation='submit_job' AND source_id=ANY($1::text[]) AND slug=ANY($2::text[])
      AND (intent->>'preview_hash'=$3 OR request_id=ANY($4::uuid[]))`, params: [['s1'], ['notes/a'], 'hash', ['00000000-0000-0000-0000-000000000001']] }]);
});

// The master caller rendered this statement from its predicate builders; the doctor helper the member reuses holds the same
// text with `a = b` written `a=b` in the two withdrawal subqueries, so the compare ignores the spaces around `=`.
const squash = (sql: string) => sql.replace(/\s+/g, ' ').replace(/ ?= ?/g, '=').trim();
test('listOntologyFactCandidates reuses the doctor helper, whose statement is the repair caller\'s master statement', async () => {
  const { raw, calls } = recorder([[]]);
  await doctorDerived.listOntologyFactCandidates(raw, ['s1']);
  expect(calls).toHaveLength(1);
  expect(squash(calls[0]!.text)).toBe(squash(`
    SELECT f.id, f.source_id, f.entity_slug, f.dimension, f.source, f.source_markdown_slug AS page, f.row_num,
           to_char(f.expired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expired_at,
           (EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility AND (w.subject='*' OR w.subject=f.entity_slug) AND w.fact_hash = fp.fp) OR EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility AND (w.subject='*' OR w.subject=f.entity_slug) AND w.fact_hash = fp.fp_v1)) AS withdrawn,
           f.consolidated_into IS NOT NULL AS consolidated,
           EXISTS (SELECT 1 FROM facts d WHERE d.source_id=f.source_id AND d.entity_slug=f.entity_slug
  AND d.dimension=f.dimension AND d.value_hash=f.value_hash AND d.source_markdown_slug=f.source
  AND d.valid_from=f.valid_from AND d.id<>f.id) AS duplicate
      FROM facts f
      CROSS JOIN LATERAL (SELECT gbrain_fact_fingerprint(f.fact) AS fp, gbrain_fact_fingerprint_v1(f.fact) AS fp_v1 OFFSET 0) fp
     WHERE f.source_id=ANY($1::text[]) AND f.dimension IS NOT NULL AND f.entity_slug IS NOT NULL AND f.source IS NOT NULL
       AND (f.row_num IS NOT NULL OR f.source_markdown_slug IS DISTINCT FROM f.source) AND COALESCE(source, '') NOT LIKE 'cli:extract-conversation-facts%'
     ORDER BY f.id`));
  expect(calls[0]!.params).toEqual([['s1']]);
  expect(calls[0]!.text).toContain(NOT_CONVERSATION_SLOT_SQL);
});

test('the read helpers hand back the rows the callers read, with ids as numbers where the caller compared them as numbers', async () => {
  const live = recorder([[{ id: '7', entity_slug: 'people/a', row_num: '3', source_markdown_slug: 'notes/a' }, { id: 8, entity_slug: null, row_num: null, source_markdown_slug: null }]]);
  expect(await repairApplies.listLiveDuplicateRows(live.raw, 's1', [7, 8], 'world', 'fp')).toEqual([
    { id: 7, entity_slug: 'people/a', row_num: 3, source_markdown_slug: 'notes/a' }, { id: 8, entity_slug: null, row_num: null, source_markdown_slug: null }]);
  const page = recorder([[{ id: '5', compiled_truth: 'body', max_row: '4' }]]);
  expect(await a2.readFactRestorePage(page.raw, 's1', 'notes/a')).toEqual({ id: 5, compiled_truth: 'body', max_row: 4 });
  expect(await a2.readFactRestorePage(recorder([[]]).raw, 's1', 'notes/a')).toBeNull();
  expect(await a2.readLivePageByPath(recorder([[]]).raw, 's1', 'x.md')).toBeNull();
  expect(await repairApplies.hasDatabaseOnlyClaim(recorder([[{ id: 1 }]]).raw, 's1', 'e', 'f')).toBe(true);
  expect(await repairApplies.hasDatabaseOnlyClaim(recorder([[]]).raw, 's1', 'e', 'f')).toBe(false);
  expect(await repairApplies.readSourceCloneRow(recorder([[]]).raw, 's1')).toBeNull();
});

test('the spelled-out withdrawal SQL equals the builders master called', async () => {
  const { factFingerprintsLateralSql, isWithdrawnFactSql } = await import('../src/core/facts/withdrawal-join-sql.ts');
  const { withdrawalCoversFactSql } = await import('../src/core/access/member-facts.ts');
  expect(a2.LATERAL_FINGERPRINTS_SQL).toBe(factFingerprintsLateralSql('f', 'fp'));
  expect(a2.IS_WITHDRAWN_BY_COVERAGE_SQL).toBe(isWithdrawnFactSql({ subjectSql: withdrawalCoversFactSql('w', 'f'), fpExpr: 'fp.fp', fpV1Expr: 'fp.fp_v1' }));
});
