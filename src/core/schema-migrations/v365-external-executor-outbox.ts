import type { Migration } from './types.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// External executor (jobs.executor = external, src/core/executor/external/):
//   - gbrain_events: the work-signal outbox an external executor polls with
//     list_events (cursor = id, kept 7 days); one row per idempotency key;
//   - gbrain_maintenance_runs: run_maintenance idempotency (same key and
//     cursor answer the stored result without redoing the work);
//   - gbrain_maintenance_items: agentic work items handed out by
//     plan_maintenance and accepted once by submit_maintenance_result.
// Operational state, never brain content: empty unless an external executor
// is configured. Nothing is rewritten on upgrade. No schema.sql mirror, like v313.
export const v365: Migration = {
  version: 365,
  name: 'external_executor_outbox',
  idempotent: true,
  sql: `
CREATE TABLE IF NOT EXISTS gbrain_events (
  id BIGSERIAL PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('source_changed', 'ingest_received', 'github_webhook', 'facts_pending', 'embed_backlog')),
  source_id TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 512),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS gbrain_events_idempotency_key_idx ON gbrain_events (idempotency_key);
CREATE INDEX IF NOT EXISTS gbrain_events_created_at_idx ON gbrain_events (created_at);
CREATE TABLE IF NOT EXISTS gbrain_maintenance_runs (
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 512),
  cursor TEXT NOT NULL DEFAULT '',
  phase TEXT NOT NULL,
  result JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (idempotency_key, cursor)
);
CREATE INDEX IF NOT EXISTS gbrain_maintenance_runs_created_at_idx ON gbrain_maintenance_runs (created_at);
CREATE TABLE IF NOT EXISTS gbrain_maintenance_items (
  phase TEXT NOT NULL,
  item_id TEXT NOT NULL CHECK (length(item_id) BETWEEN 1 AND 256),
  source_id TEXT,
  state TEXT NOT NULL DEFAULT 'planned' CHECK (state IN ('planned', 'submitted')),
  plan JSONB NOT NULL DEFAULT '{}'::jsonb,
  planned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  submitted_at TIMESTAMPTZ,
  idempotency_key TEXT,
  outcome JSONB,
  PRIMARY KEY (phase, item_id)
);
CREATE INDEX IF NOT EXISTS gbrain_maintenance_items_state_idx ON gbrain_maintenance_items (phase, state, planned_at);
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles pr WHERE pg_has_role(current_user, pr.oid, 'USAGE') AND (pr.rolbypassrls OR pr.rolsuper)) THEN
    ALTER TABLE gbrain_events ENABLE ROW LEVEL SECURITY;
    ALTER TABLE gbrain_maintenance_runs ENABLE ROW LEVEL SECURITY;
    ALTER TABLE gbrain_maintenance_items ENABLE ROW LEVEL SECURITY;
  END IF;
END $rls$;
`,
};
