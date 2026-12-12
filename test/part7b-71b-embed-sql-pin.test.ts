import { expect, test } from 'bun:test';
import * as embedSql from '../src/core/engine-sql/part7b-71b.ts';
import { sameStatements } from './helpers/part7b-74-same-statements.ts';

/**
 * Master SQL pins (commit 509054b0be) for the fact embedding backfill's two statements that moved off `executeRaw`
 * in part 7b: `readOversizedStaleFacts` (src/core/facts/embedding-identity.ts) and the config lock in
 * `embedStaleFacts` (src/core/embed-facts.ts). The oversized text is the composed statement master ran, captured by
 * running master's own function at that commit, not by rendering the helper under test.
 *
 * The member builds the statement with sqlFragment, which numbers one bind per use instead of master's hand-written `$1` used
 * twice (the engine-sql dynamic-SQL guard bans hand-written placeholders in composed statements). The oversized pins therefore
 * compare the sent statement with every bind inlined against master's text with its binds inlined
 * (test/helpers/part7b-74-same-statements.ts): ONLY the bind numbering differs.
 */

type Raw = Parameters<typeof embedSql.listOversizedStaleFacts>[0];
type Call = { text: string; params?: unknown[] };
function recorder(): { raw: Raw; calls: Call[] } {
  const calls: Call[] = [];
  const raw = (async (text: string, params?: unknown[]) => { calls.push(params === undefined ? { text } : { text, params }); return []; }) as unknown as Raw;
  return { raw, calls };
}

const MASTER_OVERSIZED_SQL = "SELECT f.id::text, f.source_id, f.source_markdown_slug AS slug, f.fact FROM facts f\n      CROSS JOIN LATERAL (SELECT gbrain_fact_fingerprint(f.fact) AS fp, gbrain_fact_fingerprint_v1(f.fact) AS fp_v1 OFFSET 0) fp\n      WHERE ($1::text IS NULL OR f.source_id = $1) AND f.expired_at IS NULL AND f.superseded_by IS NULL\n  AND (f.valid_until IS NULL OR f.valid_until>now())\n  AND NOT (f.source = ANY($2::text[]))\n  AND EXISTS (SELECT 1 FROM sources s WHERE s.id=f.source_id AND NOT s.archived)\n  AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id\n    AND p.slug=f.source_markdown_slug AND p.deleted_at IS NOT NULL) AND (f.embedding IS NULL OR f.embedding_model IS DISTINCT FROM $3\n  OR f.embedded_text_hash IS DISTINCT FROM md5(f.fact) OR vector_dims(f.embedding)<>$4::int)\n        AND octet_length(f.fact) > $5::int AND (NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id IS NOT DISTINCT FROM f.source_id AND w.visibility IS NOT DISTINCT FROM f.visibility AND (w.subject = ANY(ARRAY['*', COALESCE(f.entity_slug, '*'), f.source_markdown_slug]) AND (CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN w.subject = f.source_markdown_slug\n    ELSE (w.subject = '*' OR w.subject = COALESCE(f.entity_slug, '*') OR (false AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') OR COALESCE(f.source_markdown_slug, '') = 'memory/scope') AND w.subject = f.source_markdown_slug)) END)) AND w.fact_hash = fp.fp) AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id IS NOT DISTINCT FROM f.source_id AND w.visibility IS NOT DISTINCT FROM f.visibility AND (w.subject = ANY(ARRAY['*', COALESCE(f.entity_slug, '*'), f.source_markdown_slug]) AND (CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN w.subject = f.source_markdown_slug\n    ELSE (w.subject = '*' OR w.subject = COALESCE(f.entity_slug, '*') OR (false AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') OR COALESCE(f.source_markdown_slug, '') = 'memory/scope') AND w.subject = f.source_markdown_slug)) END)) AND w.fact_hash = fp.fp_v1)\n    AND (NOT (NOT starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') AND COALESCE(strpos(f.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page\n    WHERE unbacked_page.source_id = f.source_id AND unbacked_page.slug = f.entity_slug AND unbacked_page.deleted_at IS NULL), false)) OR (NOT COALESCE((f.source_id, f.visibility, fp.fp) IN (SELECT wu.source_id, wu.visibility, wu.fact_hash\n    FROM fact_withdrawals wu WHERE NOT (starts_with(wu.subject, 'memory/members/') OR wu.subject = 'memory/scope') AND ($1::text IS NULL OR wu.source_id = $1)), false)\n      AND NOT COALESCE((f.source_id, f.visibility, fp.fp_v1) IN (SELECT wu.source_id, wu.visibility, wu.fact_hash\n    FROM fact_withdrawals wu WHERE NOT (starts_with(wu.subject, 'memory/members/') OR wu.subject = 'memory/scope') AND ($1::text IS NULL OR wu.source_id = $1)), false)))) ORDER BY f.id LIMIT 10000";
const AUDIT_ROW_SOURCES = ["cli:extract-conversation-facts:terminal:v2", "cli:extract-conversation-facts:non-extractable:v2", "cli:extract-conversation-facts:terminal"];

test('listOversizedStaleFacts retains master\'s statement and bind vector for one source', async () => {
  const { raw, calls } = recorder();
  await embedSql.listOversizedStaleFacts(raw, { sourceId: 'src', model: 'model', dims: 3, maxTokens: 9 });
  sameStatements(calls, [{ text: MASTER_OVERSIZED_SQL, params: ['src', AUDIT_ROW_SOURCES, 'model', 3, 9] }]);
});

test('listOversizedStaleFacts without a source binds null so every source is read', async () => {
  const { raw, calls } = recorder();
  await embedSql.listOversizedStaleFacts(raw, { model: 'model', dims: 3, maxTokens: 9 });
  sameStatements(calls, [{ text: MASTER_OVERSIZED_SQL, params: [null, AUDIT_ROW_SOURCES, 'model', 3, 9] }]);
});

test('lockFactEmbeddingConfig retains master\'s share-lock statement with no binds', async () => {
  const { raw, calls } = recorder();
  await embedSql.lockFactEmbeddingConfig(raw);
  expect(calls).toEqual([{ text: "SELECT key FROM config WHERE key IN ('embedding_model','embedding_dimensions','embedding_disabled') ORDER BY key FOR SHARE" }]);
});
