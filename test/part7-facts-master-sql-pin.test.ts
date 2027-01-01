/**
 * Immutable 9fa8fa5ee338326501ac967f37d95958f05bf05e caller SQL pins for Track 2 facts.
 * These statements are captured from the pinned master callers, not generated from the typed leaf.
 */
import { expect, test } from 'bun:test';
import * as facts from '../src/core/engine-sql/part7-facts.ts';
import { factProvenanceSlugSql } from '../src/core/facts/provenance-slug-sql.ts';

type Call = { text: string; params: unknown[] };
function recorder(rows: unknown[][] = []): { exec: Parameters<typeof facts.expireFactInPlace>[0]; calls: Call[] } {
  const calls: Call[] = [];
  const exec = {
    dialect: 'postgres', capabilities: { maxBindParamsPerStatement: 65_533, transactionAdvisoryLocks: true, probesEmbeddingCast: true },
    executeRaw: async (text: string, params: unknown[] = []) => { calls.push({ text, params }); return rows.shift() ?? []; },
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) => { calls.push({ text: '<transaction>', params: [] }); return fn(exec); },
  } as Parameters<typeof facts.expireFactInPlace>[0];
  return { exec, calls };
}

test('expireFactInPlace retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[]]);
  await facts.expireFactInPlace(exec, 'src', 9);
  expect(calls).toEqual([{ text: 'UPDATE facts SET expired_at = COALESCE(expired_at, now()) WHERE id = $1 AND source_id = $2', params: [9, 'src'] }]);
});

test('expireAndDetachFact retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[]]);
  await facts.expireAndDetachFact(exec, 'src', 10);
  expect(calls).toEqual([{ text: `UPDATE facts SET expired_at = COALESCE(expired_at, now()), row_num = NULL
        WHERE id = $1 AND source_id = $2`, params: [10, 'src'] }]);
});

test('setFactSupersededBy retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[]]);
  await facts.setFactSupersededBy(exec, 'src', 10, 22);
  expect(calls).toEqual([{ text: 'UPDATE facts SET superseded_by = $1 WHERE id = $2 AND source_id = $3', params: [22, 10, 'src'] }]);
});

test('updateFenceFactCells retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[]]);
  await facts.updateFenceFactCells(exec, 'src', 10, { kind: 'fact', visibility: 'private', notability: 'medium', context: 'c', validFrom: null, setValidUntil: true, validUntil: null, expiredAt: null, source: 'extract', confidence: 1, claimMetric: null, claimValue: null, claimUnit: null, claimPeriod: null });
  expect(calls).toEqual([{ text: `UPDATE facts SET kind = $3, visibility = $4, notability = $5, context = $6,
          valid_from = CASE WHEN $7::timestamptz IS NULL OR valid_from = $7::timestamptz OR date_trunc('second', valid_from) = $7::timestamptz THEN valid_from ELSE $7::timestamptz END,
          valid_until = CASE WHEN $8::boolean THEN $9::timestamptz ELSE valid_until END,
          expired_at = CASE WHEN $10::timestamptz IS NULL THEN NULL ELSE COALESCE(expired_at, $10::timestamptz) END,
          source = $11, confidence = $12,
          claim_metric = $13, claim_value = $14, claim_unit = $15, claim_period = $16
        WHERE id = $1 AND source_id = $2`, params: [10, 'src', 'fact', 'private', 'medium', 'c', null, true, null, null, 'extract', 1, null, null, null, null] }]);
});

test('adoptFactIntoFence retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[]]);
  await facts.adoptFactIntoFence(exec, 'src', '11', 3, 'people/a', 'claim');
  expect(calls).toEqual([{ text: `UPDATE facts SET row_num = $1, source_markdown_slug = $2, fact = $5
            WHERE id = $3 AND source_id = $4 AND row_num IS NULL`, params: [3, 'people/a', '11', 'src', 'claim'] }]);
});

test('moveKeptFactRows retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[]]);
  await facts.moveKeptFactRows(exec, 'src', 'people/a', [2, 3], [1]);
  expect(calls).toEqual([{ text: `UPDATE facts f SET row_num = m.next FROM (
      SELECT k.id, b.top + row_number() OVER (ORDER BY k.row_num, k.id) AS next FROM facts k,
        (SELECT GREATEST(COALESCE((SELECT max(row_num) FROM facts WHERE source_id = $1 AND source_markdown_slug = $2), 0),
          COALESCE((SELECT max(c) FROM unnest($4::integer[]) AS c), 0)) AS top) b
       WHERE k.source_id = $1 AND k.id = ANY($3::bigint[]) AND k.row_num = ANY($4::integer[])) m
    WHERE f.id = m.id`, params: ['src', 'people/a', [2, 3], [1]] }]);
});

test('clearFenceHoldRows retains its master statement and bind vector', async () => {
  const { exec, calls } = recorder([[]]);
  await facts.clearFenceHoldRows(exec, { sourceId: 'src', kind: 'facts', ownerKey: 'people/a' });
  expect(calls).toEqual([{ text: `DELETE FROM derived_generations WHERE source_id=$1 AND kind=$2 AND owner_key=$3 AND state='held' AND held_reason IN ('fence_absent','no_proof')`, params: ['src', 'facts', 'people/a'] }]);
});

// #11880 added the row condition of both outcome deletes and `visibility = 'world'`: they read the page's rows through its index.
test('conversation publication leaves preserve master lock, outcome, move, stamp, narrow, and max-row statements', async () => {
  const { exec, calls } = recorder([[], [], [{ id: 8 }], [], [], [{ n: '6' }]]);
  await facts.lockPageById(exec, 7);
  await facts.deleteConversationOutcomeRows(exec, 'src', 'notes/a');
  await facts.moveConversationSourceWindows(exec, 'src', 'notes/a', [{ from: '1:2:sha', to: { occurrence_id: 2, window_ordinal: 4, window_text_sha: 'next' } }]);
  await facts.stampConversationSourceWindows(exec, [{ id: 8, w: { occurrence_id: 2, window_ordinal: 4, window_text_sha: 'next' } }]);
  await facts.narrowConversationExpiredCopies(exec, 'src', 'notes/a', ['private fact']);
  await facts.maxConversationRowNum(exec, 'src', 'notes/a');
  expect(calls).toEqual([
    { text: 'SELECT id FROM pages WHERE id = $1 FOR UPDATE', params: [7] },
    { text: `DELETE FROM facts
      WHERE source_id=$1 AND source_markdown_slug=$2 AND source = ANY($3::text[]) AND (expired_at IS NULL OR row_num IS NOT NULL) RETURNING id`, params: ['src', 'notes/a', ['cli:extract-conversation-facts:terminal:v2', 'cli:extract-conversation-facts:non-extractable:v2', 'cli:extract-conversation-facts:terminal']] },
    { text: `UPDATE facts f SET source_window = r.w FROM jsonb_to_recordset($3::text::jsonb) AS r(k text, w jsonb)
    WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.source LIKE 'cli:extract-conversation-facts%' AND (f.source_window->>'occurrence_id') || ':' || (f.source_window->>'window_ordinal') || ':' || (f.source_window->>'window_text_sha') = r.k`, params: ['src', 'notes/a', JSON.stringify([{ k: '1:2:sha', w: { occurrence_id: 2, window_ordinal: 4, window_text_sha: 'next' } }])] },
    { text: `UPDATE facts f SET source_window = r.w FROM jsonb_to_recordset($1::text::jsonb) AS r(id bigint, w jsonb) WHERE f.id = r.id`, params: [JSON.stringify([{ id: 8, w: { occurrence_id: 2, window_ordinal: 4, window_text_sha: 'next' } }])] },
    { text: `UPDATE facts SET visibility='private', write_origin=COALESCE(write_origin, '{}'::jsonb) || jsonb_build_object('narrowed', now()) WHERE source_id=$1 AND source_markdown_slug=$2
    AND source LIKE 'cli:extract-conversation-facts%' AND visibility = 'world'
    AND gbrain_fact_fingerprint(fact) IN (SELECT gbrain_fact_fingerprint(n) FROM unnest($3::text[]) AS n)`, params: ['src', 'notes/a', ['private fact']] },
    { text: 'SELECT max(row_num) AS n FROM facts WHERE source_id=$1 AND source_markdown_slug=$2', params: ['src', 'notes/a'] },
  ]);
});

// #13276 added the last condition of each expiring statement: a fact a person confirmed stays. The expiring statements also
// keep the slot of a replaced fact in write_origin, so `gbrain repair conversation-run` can give it back.
const replacedOrigin = "COALESCE(f.write_origin, '{}'::jsonb) || jsonb_build_object('replaced', jsonb_strip_nulls(jsonb_build_object('at', now(), 'dimension', f.dimension, 'value', f.value, 'value_hash', f.value_hash, 'dim_status', f.dim_status)))";
test('conversation clear variants retain master statement order, whitespace, and repeated bind vectors', async () => {
  const window = { keys: ['1:2:sha'], keep: true, unanchored: false };
  const { exec: windowExec, calls: windowCalls } = recorder([[], [{ count: '3' }]]);
  await facts.clearConversationPageFacts(windowExec, 'src', 'notes/a', window);
  const auditSources = ['cli:extract-conversation-facts:terminal:v2', 'cli:extract-conversation-facts:non-extractable:v2', 'cli:extract-conversation-facts:terminal'];
  const windowParams = ['src', 'notes/a', auditSources, false, ['1:2:sha'], true];
  expect(windowCalls).toEqual([
    { text: `UPDATE facts f SET dimension=NULL, value=NULL, value_hash=NULL, dim_status=NULL WHERE f.source_id=$1 AND f.source_markdown_slug=$2 AND f.source LIKE 'cli:extract-conversation-facts%' AND NOT (f.source = ANY($3::text[])) AND (CASE WHEN f.source_window IS NULL THEN $4::boolean AND NOT COALESCE(f.write_origin, '{}'::jsonb) ? 'handed_over' ELSE ((f.source_window->>'occurrence_id') || ':' || (f.source_window->>'window_ordinal') || ':' || (f.source_window->>'window_text_sha') = ANY($5::text[])) <> $6::boolean END) AND f.expired_at IS NOT NULL AND f.dimension IS NOT NULL`, params: windowParams },
    { text: `WITH up AS (UPDATE facts f SET expired_at=now(), write_origin=${replacedOrigin}, dimension=NULL, value=NULL, value_hash=NULL, dim_status=NULL
      WHERE f.source_id=$1 AND f.source_markdown_slug=$2 AND f.source LIKE 'cli:extract-conversation-facts%' AND NOT (f.source = ANY($3::text[])) AND (CASE WHEN f.source_window IS NULL THEN $4::boolean AND NOT COALESCE(f.write_origin, '{}'::jsonb) ? 'handed_over' ELSE ((f.source_window->>'occurrence_id') || ':' || (f.source_window->>'window_ordinal') || ':' || (f.source_window->>'window_text_sha') = ANY($5::text[])) <> $6::boolean END) AND f.expired_at IS NULL AND NOT COALESCE(f.trust_tier, '') = 'user_confirmed' RETURNING 1) SELECT COUNT(*)::text AS count FROM up`, params: windowParams },
  ]);
  const { exec: pageExec, calls: pageCalls } = recorder([[], [{ count: '2' }], [{ count: '4' }]]);
  await facts.clearConversationPageFacts(pageExec, 'src', 'notes/a');
  const pageParams = ['src', 'notes/a', auditSources];
  expect(pageCalls).toEqual([
    { text: `UPDATE facts f SET dimension=NULL, value=NULL, value_hash=NULL, dim_status=NULL WHERE f.source_id=$1 AND f.source_markdown_slug=$2 AND f.source LIKE 'cli:extract-conversation-facts%' AND NOT (f.source = ANY($3::text[])) AND f.expired_at IS NOT NULL AND f.dimension IS NOT NULL`, params: pageParams },
    { text: `WITH del AS (DELETE FROM facts f WHERE f.source_id=$1 AND f.source_markdown_slug=$2 AND f.source LIKE 'cli:extract-conversation-facts%' AND f.source = ANY($3::text[]) AND (f.expired_at IS NULL OR f.row_num IS NOT NULL) RETURNING 1)
    SELECT COUNT(*)::text AS count FROM del`, params: pageParams },
    { text: `WITH up AS (UPDATE facts f SET expired_at=now(), write_origin=${replacedOrigin}, dimension=NULL, value=NULL, value_hash=NULL, dim_status=NULL
    WHERE f.source_id=$1 AND f.source_markdown_slug=$2 AND f.source LIKE 'cli:extract-conversation-facts%' AND f.expired_at IS NULL AND NOT (f.source = ANY($3::text[])) AND NOT COALESCE(f.trust_tier, '') = 'user_confirmed' RETURNING 1)
    SELECT COUNT(*)::text AS count FROM up`, params: pageParams },
  ]);
});

test('facts read and relink leaves retain their master statements and bind vectors', async () => {
  const { exec, calls } = recorder([[], [], [], [{ id: 1 }], [{ id: 1 }]]);
  await facts.factsOrAliasesMayMatch(exec, 'src', ['alice'], ['ali']);
  await facts.expireFactsByIds(exec, 'src', [1, 2]);
  await facts.scanUnfencedFactRows(exec, 'src');
  await facts.placeRelinkedFact(exec, 'src', { action: 'link', factId: 8, slug: 'people/a', rowNum: 3, context: 'c' });
  await facts.placeRelinkedFact(exec, 'src', { action: 'retire', factId: 9, slug: 'people/a', context: 'c' });
  expect(calls).toEqual([
    { text: `SELECT 1 FROM facts WHERE source_id = $1 AND entity_slug ~ ANY($2::text[])
       UNION ALL SELECT 1 FROM page_aliases WHERE source_id = $1 AND alias_norm = ANY($3::text[])
       LIMIT 1`, params: ['src', ['(^|/)alice(-|$)'], ['ali']] },
    { text: 'UPDATE facts SET expired_at = now() WHERE source_id = $1 AND id = ANY($2::bigint[]) AND expired_at IS NULL RETURNING id', params: ['src', [1, 2]] },
    { text: `SELECT f.id, f.source_id, f.entity_slug, f.fact, f.kind, f.visibility, f.notability, f.context, f.valid_from, f.valid_until, f.source,
  f.confidence, f.claim_metric, f.claim_value, f.claim_unit, f.claim_period, f.attributed_to, f.trust_tier, f.write_origin, f.dimension, EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id AND p.slug=f.entity_slug AND p.deleted_at IS NULL) AS page_exists,
    EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id AND p.slug=f.entity_slug AND p.deleted_at IS NOT NULL) AS page_deleted FROM facts f
    WHERE f.source_id=$1 AND f.row_num IS NULL AND f.expired_at IS NULL ORDER BY f.entity_slug NULLS FIRST, f.id`, params: ['src'] },
    { text: 'UPDATE facts SET entity_slug=$3, source_markdown_slug=$3, row_num=$4::integer, context=$5 WHERE source_id=$1 AND id=$2 AND entity_slug IS NULL AND row_num IS NULL AND source_markdown_slug IS NULL AND expired_at IS NULL RETURNING id', params: ['src', 8, 'people/a', 3, 'c'] },
    { text: 'UPDATE facts SET entity_slug=$3, expired_at=now(), context=$4 WHERE source_id=$1 AND id=$2 AND entity_slug IS NULL AND row_num IS NULL AND source_markdown_slug IS NULL AND expired_at IS NULL RETURNING id', params: ['src', 9, 'people/a', 'c'] },
  ]);
});

test('conversation relink branches retain the pinned master predicates and positional binds', async () => {
  const { exec, calls } = recorder([[{ id: 8 }], [{ id: 9 }]]);
  await facts.linkConversationFact(exec, 'src', {
    factId: 8, pageSlug: 'notes/a', fact: 'claim', entitySlug: 'people/a', context: 'linked', from: null,
  });
  await facts.linkConversationFact(exec, 'src', {
    factId: 9, pageSlug: 'notes/a', fact: 'claim', entitySlug: 'people/a', context: 'relinked', from: 'alice',
  });
  const auditSources = ['cli:extract-conversation-facts:terminal:v2', 'cli:extract-conversation-facts:non-extractable:v2', 'cli:extract-conversation-facts:terminal'];
  expect(calls).toEqual([
    { text: `UPDATE facts f SET entity_slug = $4, context = $5 WHERE f.source_id = $1 AND f.id = $2 AND f.source_markdown_slug = $3 AND f.fact = $6
          AND f.entity_slug IS NULL AND f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now()) AND COALESCE(f.context, '') NOT LIKE '%speaker unknown%' AND (f.attributed_to IS NULL OR f.attributed_to='user') AND f.source LIKE 'cli:extract-conversation-facts%' AND f.source <> ALL($7::text[])
          AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = $1 AND p.slug = $4 AND p.deleted_at IS NULL) RETURNING f.id`, params: ['src', 8, 'notes/a', 'people/a', 'linked', 'claim', auditSources] },
    { text: `UPDATE facts f SET entity_slug = $4, context = $5 WHERE f.source_id = $1 AND f.id = $2 AND f.source_markdown_slug = $3 AND f.fact = $6
          AND f.entity_slug = $8 AND COALESCE(strpos(f.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page
    WHERE unbacked_page.source_id = f.source_id AND unbacked_page.slug = f.entity_slug AND unbacked_page.deleted_at IS NULL), false) AND f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now()) AND (f.attributed_to IS NULL OR f.attributed_to = 'user') AND f.source LIKE 'cli:extract-conversation-facts%' AND f.source <> ALL($7::text[])
          AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = $1 AND p.slug = $4 AND p.deleted_at IS NULL) RETURNING f.id`, params: ['src', 9, 'notes/a', 'people/a', 'relinked', 'claim', auditSources, 'alice'] },
  ]);
});

test('trust tier static table variants retain master update text and return shaping', async () => {
  const { exec, calls } = recorder([[], [{ id: 4 }], [{ id: 5 }]]);
  expect(await facts.setRowTrustTier(exec, 'facts', 3, 'verified', '{"tier":"verified"}')).toEqual([]);
  expect(await facts.setRowTrustTier(exec, 'takes', 4, 'verified', '{"tier":"verified"}')).toEqual([4]);
  expect(await facts.setRowTrustTier(exec, 'pages', 5, 'verified', '{"tier":"verified"}')).toEqual([5]);
  for (const [table, id] of [['facts', 3], ['takes', 4], ['pages', 5]] as const) {
    expect(calls.shift()).toEqual({ text: `UPDATE ${table} SET trust_tier = $2,
            write_origin = COALESCE(write_origin, '{}'::jsonb) || jsonb_build_object('owner_decision', $3::text::jsonb)
          WHERE id = $1 RETURNING id`, params: [id, 'verified', '{"tier":"verified"}'] });
  }
});

test('embedding census, batch, and both vector install variants pin master PR #11356 text, binds, and count', async () => {
  // Master commit 17838ef5cb (#11350/#11356): one anti-join per fingerprint behind an OFFSET 0
  // lateral (factFingerprintsLateralSql), so Postgres never recomputes gbrain_fact_fingerprint*
  // per (fact, withdrawal) pair; the batch row carries not_withdrawn for the caller's filter.
  // #13533: a page the owner marked embed_skip counts like a deleted one, and so does the page a fact records as its origin.
  const marked = (alias: string) => `(COALESCE(${alias}.frontmatter, '{}'::jsonb) ? 'embed_skip' AND ${alias}.frontmatter->'embed_skip'->>'reason' IS DISTINCT FROM 'oversized')`;
  const unsentPage = `(p.deleted_at IS NOT NULL OR ${marked('p')}))`;
  const unsentOrigin = `
  AND NOT EXISTS (SELECT 1 FROM pages o WHERE o.source_id=f.source_id
    AND o.slug=${factProvenanceSlugSql('f')} AND ${marked('o')})`;
  const censusText = `SELECT count(*)::text AS count, COALESCE(max(f.id),0)::text AS last_id FROM facts f CROSS JOIN LATERAL (SELECT gbrain_fact_fingerprint(f.fact) AS fp, gbrain_fact_fingerprint_v1(f.fact) AS fp_v1 OFFSET 0) fp WHERE f.source_id = $1 AND f.expired_at IS NULL AND f.superseded_by IS NULL
  AND (f.valid_until IS NULL OR f.valid_until>now())
  AND NOT (f.source = ANY($2::text[]))
  AND EXISTS (SELECT 1 FROM sources s WHERE s.id=f.source_id AND NOT s.archived)
  AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id
    AND p.slug=f.source_markdown_slug AND ${unsentPage}${unsentOrigin} AND (f.embedding IS NULL OR f.embedding_model IS DISTINCT FROM $3
  OR f.embedded_text_hash IS DISTINCT FROM md5(f.fact) OR vector_dims(f.embedding)<>$4::int) AND (NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = $1 AND w.visibility IS NOT DISTINCT FROM f.visibility AND (w.subject = ANY(ARRAY['*', COALESCE(f.entity_slug, '*'), f.source_markdown_slug]) AND (CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN w.subject = f.source_markdown_slug
    ELSE (w.subject = '*' OR w.subject = COALESCE(f.entity_slug, '*') OR (false AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') OR COALESCE(f.source_markdown_slug, '') = 'memory/scope') AND w.subject = f.source_markdown_slug)) END)) AND w.fact_hash = fp.fp) AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = $1 AND w.visibility IS NOT DISTINCT FROM f.visibility AND (w.subject = ANY(ARRAY['*', COALESCE(f.entity_slug, '*'), f.source_markdown_slug]) AND (CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN w.subject = f.source_markdown_slug
    ELSE (w.subject = '*' OR w.subject = COALESCE(f.entity_slug, '*') OR (false AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') OR COALESCE(f.source_markdown_slug, '') = 'memory/scope') AND w.subject = f.source_markdown_slug)) END)) AND w.fact_hash = fp.fp_v1)
    AND (NOT (NOT starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') AND COALESCE(strpos(f.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page
    WHERE unbacked_page.source_id = f.source_id AND unbacked_page.slug = f.entity_slug AND unbacked_page.deleted_at IS NULL), false)) OR (NOT COALESCE((f.source_id, f.visibility, fp.fp) IN (SELECT wu.source_id, wu.visibility, wu.fact_hash
    FROM fact_withdrawals wu WHERE NOT (starts_with(wu.subject, 'memory/members/') OR wu.subject = 'memory/scope') AND wu.source_id = $1), false)
      AND NOT COALESCE((f.source_id, f.visibility, fp.fp_v1) IN (SELECT wu.source_id, wu.visibility, wu.fact_hash
    FROM fact_withdrawals wu WHERE NOT (starts_with(wu.subject, 'memory/members/') OR wu.subject = 'memory/scope') AND wu.source_id = $1), false))))`;
  const batchText = `WITH candidate AS MATERIALIZED (
         SELECT f.id, f.source_id, f.fact, f.entity_slug, f.source_markdown_slug, f.visibility, f.xmin::text AS version
           FROM facts f
          WHERE f.source_id = $1 AND f.expired_at IS NULL AND f.superseded_by IS NULL
  AND (f.valid_until IS NULL OR f.valid_until>now())
  AND NOT (f.source = ANY($2::text[]))
  AND EXISTS (SELECT 1 FROM sources s WHERE s.id=f.source_id AND NOT s.archived)
  AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id
    AND p.slug=f.source_markdown_slug AND ${unsentPage}${unsentOrigin} AND (f.embedding IS NULL OR f.embedding_model IS DISTINCT FROM $3
  OR f.embedded_text_hash IS DISTINCT FROM md5(f.fact) OR vector_dims(f.embedding)<>$4::int) AND f.id > $5::bigint AND f.id <= $6::bigint
          ORDER BY f.id LIMIT $7
       )
       SELECT f.id::text, f.fact, f.version, ((NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = $1 AND w.visibility = f.visibility AND (w.subject = ANY(ARRAY['*', COALESCE(f.entity_slug, '*'), f.source_markdown_slug]) AND (CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN w.subject = f.source_markdown_slug
    ELSE (w.subject = '*' OR w.subject = COALESCE(f.entity_slug, '*') OR (false AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') OR COALESCE(f.source_markdown_slug, '') = 'memory/scope') AND w.subject = f.source_markdown_slug)) END)) AND w.fact_hash = fp.fp) AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = $1 AND w.visibility = f.visibility AND (w.subject = ANY(ARRAY['*', COALESCE(f.entity_slug, '*'), f.source_markdown_slug]) AND (CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN w.subject = f.source_markdown_slug
    ELSE (w.subject = '*' OR w.subject = COALESCE(f.entity_slug, '*') OR (false AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') OR COALESCE(f.source_markdown_slug, '') = 'memory/scope') AND w.subject = f.source_markdown_slug)) END)) AND w.fact_hash = fp.fp_v1)
    AND (NOT (NOT starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') AND COALESCE(strpos(f.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page
    WHERE unbacked_page.source_id = f.source_id AND unbacked_page.slug = f.entity_slug AND unbacked_page.deleted_at IS NULL), false)) OR NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = $1 AND w.visibility = f.visibility AND (NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope') AND NOT (CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN w.subject = f.source_markdown_slug
    ELSE (w.subject = '*' OR w.subject = COALESCE(f.entity_slug, '*') OR (false AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') OR COALESCE(f.source_markdown_slug, '') = 'memory/scope') AND w.subject = f.source_markdown_slug)) END)) AND w.fact_hash = fp.fp) AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = $1 AND w.visibility = f.visibility AND (NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope') AND NOT (CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN w.subject = f.source_markdown_slug
    ELSE (w.subject = '*' OR w.subject = COALESCE(f.entity_slug, '*') OR (false AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') OR COALESCE(f.source_markdown_slug, '') = 'memory/scope') AND w.subject = f.source_markdown_slug)) END)) AND w.fact_hash = fp.fp_v1)))) AS not_withdrawn
         FROM candidate f CROSS JOIN LATERAL (SELECT gbrain_fact_fingerprint(f.fact) AS fp, gbrain_fact_fingerprint_v1(f.fact) AS fp_v1 OFFSET 0) fp
        ORDER BY f.id`;
  const installWhere = `f.source_id = $1 AND f.expired_at IS NULL AND f.superseded_by IS NULL
  AND (f.valid_until IS NULL OR f.valid_until>now())
  AND NOT (f.source = ANY($2::text[]))
  AND (NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility AND (w.subject = ANY(ARRAY['*', COALESCE(f.entity_slug, '*'), f.source_markdown_slug]) AND (CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN w.subject = f.source_markdown_slug
    ELSE (w.subject = '*' OR w.subject = COALESCE(f.entity_slug, '*') OR (false AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') OR COALESCE(f.source_markdown_slug, '') = 'memory/scope') AND w.subject = f.source_markdown_slug)) END)) AND w.fact_hash = gbrain_fact_fingerprint(f.fact)) AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility AND (w.subject = ANY(ARRAY['*', COALESCE(f.entity_slug, '*'), f.source_markdown_slug]) AND (CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN w.subject = f.source_markdown_slug
    ELSE (w.subject = '*' OR w.subject = COALESCE(f.entity_slug, '*') OR (false AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') OR COALESCE(f.source_markdown_slug, '') = 'memory/scope') AND w.subject = f.source_markdown_slug)) END)) AND w.fact_hash = gbrain_fact_fingerprint_v1(f.fact))
    AND (NOT (NOT starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') AND COALESCE(strpos(f.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page
    WHERE unbacked_page.source_id = f.source_id AND unbacked_page.slug = f.entity_slug AND unbacked_page.deleted_at IS NULL), false)) OR NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility AND (NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope') AND NOT (CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN w.subject = f.source_markdown_slug
    ELSE (w.subject = '*' OR w.subject = COALESCE(f.entity_slug, '*') OR (false AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') OR COALESCE(f.source_markdown_slug, '') = 'memory/scope') AND w.subject = f.source_markdown_slug)) END)) AND w.fact_hash = gbrain_fact_fingerprint(f.fact)) AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility AND (NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope') AND NOT (CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN w.subject = f.source_markdown_slug
    ELSE (w.subject = '*' OR w.subject = COALESCE(f.entity_slug, '*') OR (false AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') OR COALESCE(f.source_markdown_slug, '') = 'memory/scope') AND w.subject = f.source_markdown_slug)) END)) AND w.fact_hash = gbrain_fact_fingerprint_v1(f.fact))))
  AND EXISTS (SELECT 1 FROM sources s WHERE s.id=f.source_id AND NOT s.archived)
  AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id
    AND p.slug=f.source_markdown_slug AND ${unsentPage}${unsentOrigin} AND (f.embedding IS NULL OR f.embedding_model IS DISTINCT FROM $3
  OR f.embedded_text_hash IS DISTINCT FROM md5(f.fact) OR vector_dims(f.embedding)<>$4::int)`;
  const auditSources = ['cli:extract-conversation-facts:terminal:v2', 'cli:extract-conversation-facts:non-extractable:v2', 'cli:extract-conversation-facts:terminal'];
  const guardConfig = "SELECT key, value FROM config WHERE key IN ('embedding_model','embedding_dimensions','embedding_disabled') ORDER BY key FOR SHARE";
  const guardSource = 'SELECT incarnation,archived FROM sources WHERE id=$1 FOR SHARE'; // persistence-claims.ts readSourceMembership(lock)
  const config = [{ key: 'embedding_dimensions', value: '3' }, { key: 'embedding_model', value: 'model' }];
  const source = [{ incarnation: 'inc', archived: false }];
  const { exec, calls } = recorder([[{ count: '2', last_id: '9' }], [{ id: '7', fact: 'a', version: '11', not_withdrawn: true }], config, source, [{ id: '7' }], config, source, []]);
  expect(await facts.readStaleFactEmbeddingCensus(exec, { sourceId: 'src', model: 'model', dims: 3, afterId: '0', lastId: '0', limit: 0 })).toEqual({ count: 2, lastId: '9' });
  expect(await facts.listStaleFactEmbeddingBatch(exec, { sourceId: 'src', model: 'model', dims: 3, afterId: '2', lastId: '9', limit: 4 })).toEqual([{ id: '7', fact: 'a', version: '11', not_withdrawn: true }]);
  expect(await facts.installFactEmbeddings(exec, { sourceId: 'src', incarnation: 'inc', model: 'model', dims: 3, columnType: 'halfvec', expect: { model: 'model', dims: '3' }, rows: [{ id: '7', version: '11', embedding: '[1,2,3]' }] })).toEqual({ installed: 1 });
  expect(await facts.installFactEmbeddings(exec, { sourceId: 'src', incarnation: 'inc', model: 'model', dims: 3, columnType: 'vector', expect: { model: 'model', dims: '3' }, rows: [{ id: '8', version: '12', embedding: '[4,5,6]' }] })).toEqual({ installed: 0 });
  expect(calls).toEqual([
    { text: censusText, params: ['src', auditSources, 'model', 3] },
    { text: batchText, params: ['src', auditSources, 'model', 3, '2', '9', 4] },
    // The install's own re-check (not master text: master's caller ran these checks in its transaction), then master's statement.
    { text: '<transaction>', params: [] },
    { text: guardConfig, params: [] },
    { text: guardSource, params: ['src'] },
    { text: `UPDATE facts f SET embedding=$7::halfvec, embedded_at=now(),
             embedding_model=$3,embedded_text_hash=md5(f.fact)
             WHERE ${installWhere} AND f.id=$5::bigint AND f.xmin::text=$6 RETURNING f.id::text`, params: ['src', auditSources, 'model', 3, '7', '11', '[1,2,3]'] },
    { text: '<transaction>', params: [] },
    { text: guardConfig, params: [] },
    { text: guardSource, params: ['src'] },
    { text: `UPDATE facts f SET embedding=$7::vector, embedded_at=now(),
             embedding_model=$3,embedded_text_hash=md5(f.fact)
             WHERE ${installWhere} AND f.id=$5::bigint AND f.xmin::text=$6 RETURNING f.id::text`, params: ['src', auditSources, 'model', 3, '8', '12', '[4,5,6]'] },
  ]);
});
