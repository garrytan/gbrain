/**
 * Transactional GBrain Work Graph schema (v361).
 *
 * A work item is named by its project and objective_id together: two projects may
 * use the same id for different work. Every row about a work item is tied to that
 * pair, and an idempotency key is unique within its project.
 *
 * Single authoritative Postgres work graph shared across PGLite and PostgreSQL:
 *   - work_principals: server-side presented-token principal bindings (hashed tokens only)
 *   - work_objectives: versioned work items with monotonic revision, state_rank, pinned_skill_refs
 *   - work_claims: atomic single-TX claim leases with UNIQUE active-claim & idempotency_key
 *   - work_evidence: append-only content-addressed 64-hex sha256 evidence bound to worker_operation_id
 *   - work_holds: active hold records with ZERO MCP release path
 *   - work_events: append-only transactional audit + idempotency + late_acks ledger
 *   - work_watches: durable watch supersession vs genuine cancellation state
 *   - work_routes: source repository -> project and target captain
 *   - work_outbox: pending notifications written in the same transaction as the state they announce
 *   - work_inbox_cursors: last arrival position up to which every message of an objective is handled
 */

export const WORK_GRAPH_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS work_principals (
  token_sha256 TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'worker' CHECK (length(btrim(role)) > 0),
  scopes TEXT[] NOT NULL DEFAULT '{}'::text[],
  isolation_domains TEXT[] NOT NULL DEFAULT '{}'::text[],
  project_id TEXT,
  task_id TEXT,
  objective_id TEXT,
  thread_id TEXT,
  expires_at TIMESTAMPTZ,
  revoked BOOLEAN NOT NULL DEFAULT false,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS work_objectives (
  project_id TEXT NOT NULL,
  objective_id TEXT NOT NULL,
  isolation_domain TEXT NOT NULL,
  task_id TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  state TEXT NOT NULL DEFAULT 'unclaimed' CHECK (state IN (
    'unclaimed',
    'queued',
    'claimed',
    'assigned',
    'acked',
    'worker_running',
    'blocked_or_hold',
    'verification_pending',
    'verified_closed'
  )),
  state_rank INTEGER NOT NULL DEFAULT 0 CHECK (state_rank BETWEEN 0 AND 7),
  owner_principal TEXT,
  worker_principal TEXT,
  verifier_principal TEXT,
  thread_id TEXT,
  worker_operation_id TEXT,
  next_action_owner TEXT,
  next_deadline_utc TIMESTAMPTZ,
  pinned_skill_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  decision_context JSONB NOT NULL DEFAULT '{}'::jsonb,
  authority_level TEXT NOT NULL DEFAULT 'context_only',
  native_approval_granted BOOLEAN NOT NULL DEFAULT false,
  effect_count INTEGER NOT NULL DEFAULT 0 CHECK (effect_count >= 0),
  depends_on TEXT[] NOT NULL DEFAULT '{}'::text[],
  dispatched_at TIMESTAMPTZ,
  pickup_grace_seconds INTEGER NOT NULL DEFAULT 300 CHECK (pickup_grace_seconds BETWEEN 1 AND 86400),
  progress_grace_seconds INTEGER CHECK (progress_grace_seconds BETWEEN 1 AND 86400),
  last_progress_at TIMESTAMPTZ,
  progress_deadline_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, objective_id)
);
CREATE TABLE IF NOT EXISTS work_claims (
  claim_id TEXT PRIMARY KEY,
  objective_id TEXT NOT NULL,
  isolation_domain TEXT NOT NULL,
  project_id TEXT NOT NULL,
  claimed_revision INTEGER NOT NULL CHECK (claimed_revision >= 1),
  resulting_revision INTEGER NOT NULL CHECK (resulting_revision >= 1),
  idempotency_key TEXT NOT NULL,
  claimer_principal TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  worker_operation_id TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  lease_expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, idempotency_key),
  FOREIGN KEY (project_id, objective_id) REFERENCES work_objectives (project_id, objective_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS work_evidence (
  seq BIGSERIAL NOT NULL UNIQUE,
  evidence_id TEXT PRIMARY KEY,
  objective_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  idempotency_key TEXT NOT NULL,
  artifact_ref TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  provenance TEXT NOT NULL,
  worker_operation_id TEXT NOT NULL,
  evidence_kind TEXT NOT NULL DEFAULT 'verification_result' CHECK (evidence_kind IN ('verification_result', 'pr_link_only', 'gate_result')),
  verification_result TEXT CHECK (verification_result IN ('passed', 'failed')),
  eligible_count INTEGER CHECK (eligible_count >= 0),
  failure_count INTEGER CHECK (failure_count >= 0),
  gate_status TEXT CHECK (gate_status IN ('passed', 'failed', 'insufficient_evidence')),
  storage_kind TEXT CHECK (storage_kind IN ('ephemeral_vm')),
  storage_expires_at TIMESTAMPTZ,
  attached_by_principal TEXT NOT NULL,
  observed_at_utc TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((evidence_kind = 'gate_result') = (gate_status IS NOT NULL)),
  UNIQUE (project_id, idempotency_key),
  FOREIGN KEY (project_id, objective_id) REFERENCES work_objectives (project_id, objective_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS work_holds (
  hold_id TEXT NOT NULL,
  objective_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  hold_kind TEXT NOT NULL DEFAULT 'protected_wait_or_hold',
  waiting_on TEXT CHECK (waiting_on IN ('owner_decision')),
  placed_by_principal TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, objective_id, hold_id),
  FOREIGN KEY (project_id, objective_id) REFERENCES work_objectives (project_id, objective_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS work_events (
  seq BIGSERIAL PRIMARY KEY,
  event_id TEXT NOT NULL,
  idempotency_key TEXT,
  objective_id TEXT,
  isolation_domain TEXT NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  event_kind TEXT NOT NULL,
  actor_principal TEXT NOT NULL,
  worker_operation_id TEXT,
  state_before TEXT,
  state_after TEXT,
  state_rank_before INTEGER,
  state_rank_after INTEGER,
  regressed BOOLEAN NOT NULL DEFAULT false,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_json JSONB,
  observed_at_utc TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, idempotency_key),
  FOREIGN KEY (project_id, objective_id) REFERENCES work_objectives (project_id, objective_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS work_watches (
  watch_id TEXT NOT NULL,
  objective_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  watch_kind TEXT NOT NULL DEFAULT 'timer',
  status TEXT NOT NULL CHECK (status IN (
    'queued',
    'open',
    'closed',
    'superseded_pending_rearm',
    'superseded_rearmed',
    'skipped_unknown',
    'genuinely_cancelled'
  )),
  watch_disposition TEXT NOT NULL DEFAULT 'queued',
  active_schedule_version INTEGER NOT NULL DEFAULT 1 CHECK (active_schedule_version >= 1),
  fire_count INTEGER NOT NULL DEFAULT 0 CHECK (fire_count >= 0),
  skipped_events_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  rearmed_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, objective_id, watch_id),
  FOREIGN KEY (project_id, objective_id) REFERENCES work_objectives (project_id, objective_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS work_routes (
  source_repo TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  isolation_domain TEXT NOT NULL,
  captain_principal TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS work_outbox (
  seq BIGSERIAL PRIMARY KEY,
  idempotency_key TEXT NOT NULL,
  objective_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('objective_routed', 'pickup_recovered', 'verification_ready')),
  target_principal TEXT,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, idempotency_key),
  FOREIGN KEY (project_id, objective_id) REFERENCES work_objectives (project_id, objective_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS work_inbox_cursors (
  project_id TEXT NOT NULL,
  objective_id TEXT NOT NULL,
  last_position BIGINT NOT NULL CHECK (last_position >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, objective_id),
  FOREIGN KEY (project_id, objective_id) REFERENCES work_objectives (project_id, objective_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_work_principals_principal_id ON work_principals (principal_id);
CREATE INDEX IF NOT EXISTS idx_work_objectives_domain_project ON work_objectives (isolation_domain, project_id, state_rank);
CREATE UNIQUE INDEX IF NOT EXISTS idx_work_claims_one_active_per_objective
  ON work_claims (project_id, objective_id)
  WHERE active = true;
CREATE INDEX IF NOT EXISTS idx_work_claims_objective ON work_claims (project_id, objective_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_work_evidence_objective ON work_evidence (project_id, objective_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_work_holds_active_objective
  ON work_holds (project_id, objective_id)
  WHERE active = true;
CREATE INDEX IF NOT EXISTS idx_work_events_objective_seq ON work_events (project_id, objective_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_work_events_kind ON work_events (project_id, objective_id, event_kind, seq ASC);
CREATE INDEX IF NOT EXISTS idx_work_events_impossible ON work_events (project_id, seq) WHERE event_kind = 'impossible_event';
CREATE INDEX IF NOT EXISTS idx_work_evidence_sole_copy ON work_evidence (project_id, objective_id, sha256) WHERE storage_kind IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_work_watches_open_external ON work_watches (project_id, objective_id)
  WHERE watch_kind = 'external_subscription' AND status = 'open';
CREATE INDEX IF NOT EXISTS idx_work_objectives_progress_deadline ON work_objectives (progress_deadline_at)
  WHERE progress_deadline_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_work_objectives_pending_pickup
  ON work_objectives (dispatched_at)
  WHERE state IN ('queued', 'assigned', 'claimed', 'acked');
CREATE INDEX IF NOT EXISTS idx_work_outbox_undelivered ON work_outbox (project_id, seq) WHERE delivered_at IS NULL;
REVOKE ALL ON work_principals FROM PUBLIC;
REVOKE ALL ON work_objectives FROM PUBLIC;
REVOKE ALL ON work_claims FROM PUBLIC;
REVOKE ALL ON work_evidence FROM PUBLIC;
REVOKE ALL ON work_holds FROM PUBLIC;
REVOKE ALL ON work_events FROM PUBLIC;
REVOKE ALL ON work_watches FROM PUBLIC;
REVOKE ALL ON work_routes FROM PUBLIC;
REVOKE ALL ON work_outbox FROM PUBLIC;
REVOKE ALL ON work_inbox_cursors FROM PUBLIC;
DO $rls$
DECLARE target TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles r WHERE pg_has_role(current_user, r.oid, 'USAGE') AND (r.rolbypassrls OR r.rolsuper)) THEN
    FOREACH target IN ARRAY ARRAY['work_principals','work_objectives','work_claims','work_evidence','work_holds','work_events','work_watches','work_routes','work_outbox','work_inbox_cursors'] LOOP
      IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = to_regclass(quote_ident(target)) AND NOT c.relrowsecurity) THEN
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', target);
      END IF;
    END LOOP;
  END IF;
END $rls$;`;
