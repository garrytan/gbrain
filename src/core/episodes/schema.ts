import { EPISODE_REMOVAL_SCHEMA_SQL } from './removal-schema.ts';

export const EPISODE_ENROLLMENT_SQL = `CREATE TABLE IF NOT EXISTS episode_enrollments (
  source_incarnation UUID PRIMARY KEY REFERENCES sources(incarnation) ON DELETE RESTRICT,
  epoch TEXT NOT NULL UNIQUE,
  project TEXT NOT NULL,
  tenant TEXT NOT NULL,
  room TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  revision BIGINT NOT NULL DEFAULT 0,
  removal_epoch BIGINT NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'enabled' CHECK (mode IN ('enabled','disabled','revoked')),
  state JSONB NOT NULL DEFAULT '{}'::jsonb
);`;

export const EPISODE_SCHEMA_SQL = `${EPISODE_REMOVAL_SCHEMA_SQL}
${EPISODE_ENROLLMENT_SQL}
CREATE TABLE IF NOT EXISTS episode_replay_seals (
  epoch TEXT NOT NULL REFERENCES episode_enrollments(epoch) ON DELETE CASCADE,
  locator BYTEA NOT NULL,
  PRIMARY KEY (epoch, locator)
);
CREATE TABLE IF NOT EXISTS episode_evidence (
  epoch TEXT NOT NULL REFERENCES episode_enrollments(epoch) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  variant_hash TEXT NOT NULL,
  revision BIGINT NOT NULL,
  data JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (epoch, event_id, variant_hash)
);
CREATE INDEX IF NOT EXISTS episode_evidence_snapshot ON episode_evidence(epoch, revision);
CREATE INDEX IF NOT EXISTS episode_evidence_expiry ON episode_evidence(epoch, expires_at);
CREATE INDEX IF NOT EXISTS episode_evidence_run ON episode_evidence(epoch, (data->>'run_id'));
CREATE INDEX IF NOT EXISTS episode_evidence_parent ON episode_evidence(epoch, (data->>'parent_run_id'));
CREATE INDEX IF NOT EXISTS episode_evidence_test ON episode_evidence(epoch, (data->>'test_id'), (data->>'error_code'));
CREATE INDEX IF NOT EXISTS episode_evidence_tool ON episode_evidence(epoch, (data->>'tool'), (data->>'status'));
CREATE INDEX IF NOT EXISTS episode_evidence_skill ON episode_evidence(epoch, (data->>'skill_id'), (data->>'revision'));
REVOKE ALL ON episode_enrollments FROM PUBLIC;
REVOKE ALL ON episode_replay_seals FROM PUBLIC;
REVOKE ALL ON episode_evidence FROM PUBLIC;
DO $rls$
DECLARE target TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles r WHERE pg_has_role(current_user, r.oid, 'USAGE') AND (r.rolbypassrls OR r.rolsuper)) THEN
    FOREACH target IN ARRAY ARRAY['episode_enrollments','episode_replay_seals','episode_evidence'] LOOP
      IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = to_regclass(quote_ident(target)) AND NOT c.relrowsecurity) THEN
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', target);
      END IF;
    END LOOP;
  END IF;
END $rls$;`;
