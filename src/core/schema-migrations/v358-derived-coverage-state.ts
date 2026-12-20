import type { Migration } from './types.ts';
import { buildIndexesOnlineOrStop, runMigrationStatement } from './helpers.ts';

// Applied by src/core/migrate.ts on the next initSchema(); the fresh-install
// CREATE TABLE in src/schema.sql carries the same columns and constraints, while
// the two new partial indexes live here via buildIndexesOnlineOrStop (as in v353)
// so schema.sql never forward-references v358 columns on pre-v358 brains and
// Postgres builds them CONCURRENTLY outside a transaction.
//
// Durable derived-state coverage schema on page_extraction_state:
// - Widens pipeline CHECK once (NOT VALID + separate VALIDATE CONSTRAINT) for
//   all five derived-state families so follow-up slices need zero further migrations.
// - Adds closed-enum outcome, revision/extractable-content/policy/lineage
//   receipts, commit-time authority snapshot, durable failure budgets, and
//   atomic in-flight lease / dispatch timestamps for queue-loss convergence.
// - Grandfathers untouched pre-migration pages via derived.facts_durable_since_at
//   and seeds only idle inline facts_backstop rows whose compiled_truth SHA-256
//   and byte length match the stored watermark (never relying on timestamps that
//   can misfire when a page is edited while an older extraction is in flight).
const PAGE_EXTRACTION_STATE_DUE_INDEX = {
  name: 'page_extraction_state_due_idx',
  table: 'page_extraction_state',
  sql: `CREATE INDEX IF NOT EXISTS page_extraction_state_due_idx
    ON page_extraction_state (pipeline, first_pending_at, last_attempted_at)
    WHERE outcome IN ('pending', 'deferred', 'failed', 'uncertain_reconciling')`,
} as const;

const PAGE_EXTRACTION_STATE_AUTHORITY_REQ_INDEX = {
  name: 'page_extraction_state_authority_req_idx',
  table: 'page_extraction_state',
  sql: `CREATE INDEX IF NOT EXISTS page_extraction_state_authority_req_idx
    ON page_extraction_state (authority_request_id)
    WHERE authority_request_id IS NOT NULL`,
} as const;

const ALTER_TABLE_ATOMIC_SQL = `ALTER TABLE page_extraction_state
  ADD COLUMN IF NOT EXISTS covered_revision TEXT,
  ADD COLUMN IF NOT EXISTS covered_extractable_hash TEXT,
  ADD COLUMN IF NOT EXISTS policy_hash TEXT,
  ADD COLUMN IF NOT EXISTS lineage_hash TEXT,
  ADD COLUMN IF NOT EXISTS outcome TEXT,
  ADD COLUMN IF NOT EXISTS first_pending_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_attempted_revision TEXT,
  ADD COLUMN IF NOT EXISTS last_attempted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS consecutive_failures INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS failure_budget_spent INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_error_code TEXT,
  ADD COLUMN IF NOT EXISTS authority_request_id UUID,
  ADD COLUMN IF NOT EXISTS write_policy JSONB,
  ADD COLUMN IF NOT EXISTS in_flight_attempt_id UUID,
  ADD COLUMN IF NOT EXISTS in_flight_owner TEXT,
  ADD COLUMN IF NOT EXISTS in_flight_lease_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS dispatched_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS in_flight_idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS provider_batch_ref TEXT,
  ADD COLUMN IF NOT EXISTS watermark_updated_at TIMESTAMPTZ,
  DROP CONSTRAINT IF EXISTS page_extraction_state_pipeline_check,
  ADD CONSTRAINT page_extraction_state_pipeline_check CHECK (pipeline IN ('facts_backstop','extract_atoms','conversation_facts','embeddings','links','remote_mention_links','synopsis','dream_summary')) NOT VALID,
  DROP CONSTRAINT IF EXISTS page_extraction_state_outcome_check,
  ADD CONSTRAINT page_extraction_state_outcome_check CHECK (outcome IS NULL OR outcome IN ('pending','deferred','failed','uncertain_reconciling','covered_populated','covered_empty','partial_truncated','skipped_policy','budget_exhausted','ambiguous_held')) NOT VALID`;

const SEED_IDLE_WATERMARKED_SQL = `UPDATE page_extraction_state s
   SET covered_revision = p.knowledge_revision::text,
       outcome = CASE
         WHEN s.input_truncated IS NOT NULL THEN 'partial_truncated'
         ELSE 'covered_populated'
       END
  FROM pages p
 WHERE p.id = s.page_id
   AND p.deleted_at IS NULL
   AND p.body_storage = 'inline'
   AND s.pipeline = 'facts_backstop'
   AND s.covered_revision IS NULL
   AND s.outcome IS NULL
   AND s.watermark_sha256 IS NOT NULL
   AND s.watermark_bytes = octet_length(convert_to(p.compiled_truth, 'UTF8'))
   AND encode(sha256(convert_to(p.compiled_truth, 'UTF8')), 'hex') = s.watermark_sha256
   AND NOT EXISTS (
     SELECT 1 FROM minion_jobs mj
      WHERE mj.name = 'facts-absorb'
        AND mj.status IN ('waiting', 'active', 'delayed', 'paused', 'waiting-children')
        AND (mj.data->>'slug') = p.slug
        AND COALESCE(mj.data->>'sourceId', 'default') = p.source_id
   )
   AND NOT EXISTS (
     SELECT 1 FROM persistence_effects pe
      WHERE pe.kind = 'facts-backstop'
        AND pe.state IN ('queued', 'running')
        AND (pe.data->>'page_id') = p.id::text
   )`;

const SEED_GRANDFATHER_CUTOFF_SQL = `INSERT INTO config (key, value)
SELECT
  'derived.facts_durable_since_at',
  to_char(MAX(updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
FROM pages
HAVING COUNT(*) > 0
ON CONFLICT (key) DO NOTHING`;

export const v358: Migration = {
  version: 358,
  name: 'derived_coverage_state',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: async (engine) => {
    await runMigrationStatement(engine, 357, ALTER_TABLE_ATOMIC_SQL);
    await runMigrationStatement(engine, 357, 'ALTER TABLE page_extraction_state VALIDATE CONSTRAINT page_extraction_state_pipeline_check');
    await runMigrationStatement(engine, 357, 'ALTER TABLE page_extraction_state VALIDATE CONSTRAINT page_extraction_state_outcome_check');
    await runMigrationStatement(engine, 357, SEED_IDLE_WATERMARKED_SQL);
    await runMigrationStatement(engine, 357, SEED_GRANDFATHER_CUTOFF_SQL);
    await buildIndexesOnlineOrStop(engine, 357, [
      PAGE_EXTRACTION_STATE_DUE_INDEX,
      PAGE_EXTRACTION_STATE_AUTHORITY_REQ_INDEX,
    ]);
  },
};
