/**
 * RULE1 regression pins for the d4ea2d097a layouts, with only the Chronicle retirement policy rebased to
 * #11323 (8b5bce24d40bac71b29835c872f3c9ad873e6fa9; chronicle/backfill.ts:24-160 and ledger.ts:21-153).
 * Each expected statement and bound array is literal: no shared SQL helper or golden participates.
 */
import { describe, expect, test } from 'bun:test';
import { listLinkPageMetadataForSlugs } from '../src/core/engine-sql/cli-reads-import.ts';
import { readChronicleBackfillBatch, type ChronicleBackfillBatchQuery } from '../src/core/engine-sql/chronicle-reads.ts';

type Capture = { text: string; params: unknown[] };
type ChroniclePin = [name: string, query: ChronicleBackfillBatchQuery, text: string, params: unknown[]];

const MASTER_METADATA_SQL = `SELECT p.slug, p.source_id, p.type, p.title, p.frontmatter->'aliases' AS aliases,
  pa.page_aliases, p.frontmatter->>'email' AS email, p.frontmatter->'emails' AS emails,
  p.frontmatter->>'subtype' AS subtype, p.frontmatter->>'legacy_type' AS legacy_type,
  p.frontmatter->>'category' AS category, p.frontmatter->>'source_type' AS source_type,
  p.frontmatter->'tags' AS tags, p.knowledge_revision FROM pages p LEFT JOIN LATERAL (SELECT jsonb_agg(alias_norm) AS page_aliases FROM page_aliases pa
  WHERE pa.source_id = p.source_id AND pa.slug = p.slug) pa ON true
        WHERE p.deleted_at IS NULL AND p.source_id = $1 AND p.slug = ANY($2::text[]) ORDER BY p.slug`;

const MASTER_GUARDS = `AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'pages' AND elig_nr.derived_id = p.id::text)) AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'quarantine')
          AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.archived = true)`;

const MASTER_CHRONICLE_RETIREMENT = `AND NOT (lower(COALESCE(p.frontmatter->>'canonical', '')) IN ('false', 'no')
    OR btrim(COALESCE(p.frontmatter->>'superseded_by', '')) <> ''
    OR btrim(COALESCE(p.frontmatter->>'merged_into', '')) <> ''
    OR lower(COALESCE(p.frontmatter->>'status', '')) ~ '(^|[^a-z])(alias|redirect|redirected)([^a-z]|$)')`;

const chronicleSql = (scope: string) => `SELECT p.id, p.source_id, p.slug, p.type, coalesce(p.compiled_truth, p.truth_lead) AS compiled_truth, p.frontmatter, p.effective_date, p.effective_date_source, p.content_hash,
              EXISTS (SELECT 1 FROM chronicle_page_state c WHERE c.page_id=p.id AND c.content_hash=p.content_hash
                AND c.extractor_version=$3 AND (
                  (c.state='extracted' AND NOT EXISTS (SELECT 1 FROM chronicle_page_state newer
                    WHERE newer.source_id=c.source_id AND newer.page_id=c.page_id AND newer.content_hash<>c.content_hash
                      AND (newer.state='extracted' OR (newer.state='skipped' AND newer.next_attempt_at IS NULL AND newer.reason IN ('not_chronicle_shaped','dream_generated','too_short','retired_page'))) AND newer.updated_at > c.updated_at))
                  OR (c.state IN ('pending','failed') AND c.trigger='backfill' AND c.attempts < 5)
                )) AS done
         FROM pages p
        WHERE p.deleted_at IS NULL
          ${MASTER_CHRONICLE_RETIREMENT}
          ${MASTER_GUARDS}
          AND (p.type = ANY($1::text[]) OR p.slug LIKE ANY($2::text[]))${scope}
        ORDER BY p.id LIMIT 500`;

const capture = (): { exec: { executeRaw: <T>(text: string, params?: unknown[]) => Promise<T[]> }; calls: Capture[] } => {
  const calls: Capture[] = [];
  return {
    exec: { executeRaw: async <T>(text: string, params: unknown[] = []) => {
      calls.push({ text, params });
      return [] as T[];
    } },
    calls,
  };
};

describe('RULE1 master SQL layout pins', () => {
  test('A1 listLinkPageMetadataForSlugs keeps the master metadata fields, lateral aliases, order, and binds', async () => {
    const { exec, calls } = capture();
    await listLinkPageMetadataForSlugs(exec as never, 'default', ['people/alice-example', 'people/bob-example']);
    expect(calls).toEqual([{ text: MASTER_METADATA_SQL, params: ['default', ['people/alice-example', 'people/bob-example']] }]);
  });

  const chroniclePins: ChroniclePin[] = [
    ['B2 default', { types: ['meeting'], slugPatterns: ['meetings/%'], extractorVersion: 2, afterId: 0 }, chronicleSql(' AND p.id > $4'), [['meeting'], ['meetings/%'], 2, 0]],
    ['B3 sources-since', { types: ['meeting'], slugPatterns: ['meetings/%'], extractorVersion: 2, sourceIds: ['default'], since: '2026-01-01', afterId: 0 }, chronicleSql(' AND p.source_id = ANY($4::text[]) AND p.updated_at >= $5::date AND p.id > $6'), [['meeting'], ['meetings/%'], 2, ['default'], '2026-01-01', 0]],
    ['B4 source', { types: ['meeting'], slugPatterns: ['meetings/%'], extractorVersion: 2, sourceId: 'default', afterId: 0 }, chronicleSql(' AND p.source_id = $4 AND p.id > $5'), [['meeting'], ['meetings/%'], 2, 'default', 0]],
  ];
  test.each(chroniclePins)('%s keeps master guard order, statement layout, and binds', async (_name, query, text, params) => {
    const { exec, calls } = capture();
    await readChronicleBackfillBatch(exec, query);
    expect(calls).toEqual([{ text, params }]);
  });
});
