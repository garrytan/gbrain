import type { Migration } from './types.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// #9820: the ledger of the opt-in Anthropic batch route (src/core/ai/batch/).
// model_batches holds one row per batch sent (or about to be sent) with its
// 128-bit id, provider id, scope fingerprint, state and the money held and
// settled; model_batch_items one row per logical request (an extract_atoms
// page or transcript) with its request hash, state and, until applied or
// 7 days old, the answer; model_batch_attempts the immutable membership of
// each batch; model_batch_source_grants the owner's consent to batch a
// private source, bound to that source's incarnation. A batch outlives its
// source (no foreign key on model_batches.source_id, and an attempt whose
// item was deleted keeps a null item): the next pickup still collects it and
// deletes it at Anthropic, so a removed source never leaves its text there.
// spend_reservations lists the spend-meter holds of the send, settled at the
// batch's actual cost. Database only, so a
// repo-less brain gets the same ledger. Nothing is rewritten on upgrade, and
// nothing reads these tables unless cycle.extract_atoms.route is batch.
// schema.sql mirrors the DDL for fresh installs.
export const MODEL_BATCHES_DDL = `
CREATE TABLE IF NOT EXISTS model_batches (
  id                 TEXT PRIMARY KEY,
  provider           TEXT NOT NULL DEFAULT 'anthropic',
  provider_batch_id  TEXT,
  phase              TEXT NOT NULL,
  source_id          TEXT NOT NULL,
  source_incarnation TEXT,
  model              TEXT NOT NULL,
  scope_fingerprint  TEXT NOT NULL,
  state              TEXT NOT NULL,
  request_count      INTEGER NOT NULL,
  manifest_hash      TEXT NOT NULL,
  reserved_usd       DOUBLE PRECISION NOT NULL DEFAULT 0,
  settled_usd        DOUBLE PRECISION NOT NULL DEFAULT 0,
  spend_reservations TEXT,
  last_error         TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at         TIMESTAMPTZ,
  ended_at           TIMESTAMPTZ,
  collected_at       TIMESTAMPTZ,
  deleted_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS model_batches_open_idx ON model_batches (phase, source_id, state);
CREATE TABLE IF NOT EXISTS model_batch_items (
  id               BIGSERIAL PRIMARY KEY,
  phase            TEXT NOT NULL,
  source_id        TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  origin_kind      TEXT NOT NULL,
  origin_key       TEXT NOT NULL,
  request_hash     TEXT NOT NULL,
  generation       INTEGER NOT NULL DEFAULT 1,
  state            TEXT NOT NULL,
  batch_attempts   INTEGER NOT NULL DEFAULT 0,
  result_body      TEXT,
  publication_ref  TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  applied_at       TIMESTAMPTZ,
  UNIQUE (phase, source_id, origin_kind, origin_key, request_hash)
);
CREATE INDEX IF NOT EXISTS model_batch_items_state_idx ON model_batch_items (phase, source_id, state);
CREATE TABLE IF NOT EXISTS model_batch_attempts (
  batch_id      TEXT NOT NULL REFERENCES model_batches(id) ON DELETE CASCADE,
  custom_id     TEXT NOT NULL,
  item_id       BIGINT REFERENCES model_batch_items(id) ON DELETE SET NULL,
  request_hash  TEXT NOT NULL,
  reserved_usd  DOUBLE PRECISION NOT NULL DEFAULT 0,
  outcome       TEXT,
  usage         TEXT,
  settled_usd   DOUBLE PRECISION,
  PRIMARY KEY (batch_id, custom_id)
);
CREATE INDEX IF NOT EXISTS model_batch_attempts_item_idx ON model_batch_attempts (item_id);
CREATE TABLE IF NOT EXISTS model_batch_source_grants (
  source_id          TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  source_incarnation TEXT NOT NULL,
  warning_version    INTEGER NOT NULL,
  granted_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

export const v346: Migration = {
  version: 346,
  name: 'model_batches',
  idempotent: true,
  sql: `${MODEL_BATCHES_DDL}
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles pr WHERE pg_has_role(current_user, pr.oid, 'USAGE') AND (pr.rolbypassrls OR pr.rolsuper)) THEN
    ALTER TABLE model_batches ENABLE ROW LEVEL SECURITY;
    ALTER TABLE model_batch_items ENABLE ROW LEVEL SECURITY;
    ALTER TABLE model_batch_attempts ENABLE ROW LEVEL SECURITY;
    ALTER TABLE model_batch_source_grants ENABLE ROW LEVEL SECURITY;
  END IF;
END $rls$;
`,
};
