/**
 * Transactional multi-harness continuity ledger schema (v357, HARNESS-287038 Phase A).
 *
 * Single authoritative continuity & side-effect admission tables shared across
 * PGLite and PostgreSQL:
 *   - tasks: canonical in-flight task state, correction_seq, lease_epoch, and
 *     task-local owner constraints (kept separate from TTY-confirmed standing rules).
 *   - task_corrections: append-only owner correction log bound to live rule_revision_digest.
 *   - action_intents: Cut C state machine + partial UNIQUE (owner_id, task_id, effect_slot)
 *     preventing duplicate sends even when a cold harness proposes a fresh op_id.
 */

export const CONTINUITY_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS tasks (
  owner_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  source_id TEXT NOT NULL DEFAULT 'default',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'cancelled')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  correction_seq INTEGER NOT NULL DEFAULT 0,
  lease_epoch INTEGER NOT NULL DEFAULT 1,
  active_harness TEXT,
  rule_revision_digest TEXT NOT NULL DEFAULT 'empty',
  constraints_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  requires_confirmed_send BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, task_id)
);
CREATE TABLE IF NOT EXISTS task_corrections (
  owner_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  correction_seq INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  actor_device_id TEXT,
  summary TEXT NOT NULL,
  patch_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  rule_revision_digest TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, task_id, correction_seq),
  FOREIGN KEY (owner_id, task_id) REFERENCES tasks (owner_id, task_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS action_intents (
  owner_id TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  op_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  intent_kind TEXT NOT NULL,
  audience_json JSONB NOT NULL,
  audience_sha256 TEXT NOT NULL,
  effect_slot TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  payload_sha256 TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'proposed',
    'approved',
    'claiming',
    'confirmed',
    'failed',
    'uncertain_reconciling',
    'invalidated',
    'expired',
    'cancelled'
  )),
  proposed_by_harness TEXT,
  proposed_correction_seq INTEGER NOT NULL,
  proposed_rule_revision_digest TEXT NOT NULL,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  approval_expires_at TIMESTAMPTZ,
  approved_correction_seq INTEGER,
  approved_rule_revision_digest TEXT,
  approved_lease_epoch INTEGER,
  approval_signature_ref TEXT,
  claim_attempt INTEGER NOT NULL DEFAULT 0,
  claimed_at TIMESTAMPTZ,
  claimed_by_harness TEXT,
  claim_lease_expires_at TIMESTAMPTZ,
  provider_idempotency_key TEXT,
  provider_receipt_json JSONB,
  failure_code TEXT,
  failure_detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, intent_id),
  UNIQUE (owner_id, op_id),
  FOREIGN KEY (owner_id, task_id) REFERENCES tasks (owner_id, task_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_tasks_owner_status_updated ON tasks (owner_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_action_intents_task_state ON action_intents (owner_id, task_id, state);
CREATE UNIQUE INDEX IF NOT EXISTS idx_action_intents_active_effect_slot
  ON action_intents (owner_id, task_id, effect_slot)
  WHERE state IN ('approved', 'claiming', 'confirmed', 'uncertain_reconciling');
REVOKE ALL ON tasks FROM PUBLIC;
REVOKE ALL ON task_corrections FROM PUBLIC;
REVOKE ALL ON action_intents FROM PUBLIC;
DO $rls$
DECLARE target TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles r WHERE pg_has_role(current_user, r.oid, 'USAGE') AND (r.rolbypassrls OR r.rolsuper)) THEN
    FOREACH target IN ARRAY ARRAY['tasks','task_corrections','action_intents'] LOOP
      IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = to_regclass(quote_ident(target)) AND NOT c.relrowsecurity) THEN
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', target);
      END IF;
    END LOOP;
  END IF;
END $rls$;`;
