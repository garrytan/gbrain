export const privateTables = [
  'gnosis_generation_heads', 'gnosis_previews', 'gnosis_history', 'gnosis_idea_policies',
  'gnosis_grants', 'gnosis_scans', 'gnosis_work', 'gnosis_attempts', 'gnosis_source_readers', 'gnosis_span_readers',
  'gnosis_actions', 'gnosis_annotations', 'gnosis_profiles',
] as const;

const RLS_TABLE_ARRAY = privateTables.map((table) => `'${table}'`).join(', ');

export const GNOSIS_PRIVATE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS gnosis_profiles (
  incarnation UUID PRIMARY KEY REFERENCES sources(incarnation) ON DELETE CASCADE,
  actor TEXT NOT NULL, binding_hash TEXT NOT NULL, enabled BOOLEAN NOT NULL,
  capacity INTEGER NOT NULL CHECK (capacity BETWEEN 1 AND 1000),
  budget INTEGER NOT NULL CHECK (budget BETWEEN 1 AND 10000),
  version UUID NOT NULL DEFAULT gen_random_uuid()
);

CREATE OR REPLACE FUNCTION gnosis_fence_classic() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF pg_catalog.row_security_active('public.gnosis_profiles') THEN
    RAISE EXCEPTION 'Private profile state is not visible to this writer';
  END IF;
  IF OLD.config->>'gnosis_profile' IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM gnosis_profiles WHERE incarnation = OLD.incarnation) THEN
      RAISE EXCEPTION 'Resume classic extraction explicitly';
    END IF;
  END IF;
  IF NEW.config->>'gnosis_profile' IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM gnosis_profiles WHERE incarnation = NEW.incarnation) THEN
      RAISE EXCEPTION 'Enable private extraction explicitly';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS gnosis_fence_classic ON sources;
CREATE TRIGGER gnosis_fence_classic BEFORE UPDATE OF config ON sources
  FOR EACH ROW WHEN (OLD.config->>'gnosis_profile' IS DISTINCT FROM NEW.config->>'gnosis_profile')
  EXECUTE FUNCTION gnosis_fence_classic();

CREATE TABLE IF NOT EXISTS gnosis_generation_heads (
  page_id BIGINT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  incarnation UUID NOT NULL REFERENCES sources(incarnation) ON DELETE CASCADE,
  idea_id UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  origin_ref UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  source_policy_ref UUID NOT NULL DEFAULT gen_random_uuid(),
  attestation JSONB,
  annotation_pin TEXT,
  processing_actor TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  page_readers TEXT[] NOT NULL DEFAULT '{}',
  reader_epoch BIGINT NOT NULL DEFAULT 1,
  last_tick TIMESTAMPTZ, last_result TEXT, last_correlation UUID,
  reviewer TEXT,
  process_allowed BOOLEAN NOT NULL DEFAULT false,
  idea_allowed BOOLEAN NOT NULL DEFAULT false,
  policy_version BIGINT NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS gnosis_generation_heads_incarnation ON gnosis_generation_heads(incarnation);

CREATE TABLE IF NOT EXISTS gnosis_idea_policies (
  page_id BIGINT NOT NULL REFERENCES gnosis_generation_heads(page_id) ON DELETE CASCADE,
  idea_id UUID PRIMARY KEY DEFAULT gen_random_uuid(), policy_ref UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  readers TEXT[] NOT NULL DEFAULT '{}', permitted BOOLEAN NOT NULL DEFAULT false, policy_version BIGINT NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS gnosis_idea_policies_page ON gnosis_idea_policies(page_id);

CREATE TABLE IF NOT EXISTS gnosis_annotations (
  page_id BIGINT NOT NULL REFERENCES gnosis_generation_heads(page_id) ON DELETE CASCADE,
  actor TEXT NOT NULL, request_id UUID NOT NULL, pin TEXT NOT NULL UNIQUE, epoch BIGINT NOT NULL, revision UUID NOT NULL,
  attestation JSONB NOT NULL, recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(actor, request_id)
);
CREATE INDEX IF NOT EXISTS gnosis_annotations_page ON gnosis_annotations(page_id);

CREATE TABLE IF NOT EXISTS gnosis_source_readers (
  incarnation UUID PRIMARY KEY REFERENCES sources(incarnation) ON DELETE CASCADE,
  readers TEXT[] NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS gnosis_span_readers (
  page_id BIGINT NOT NULL REFERENCES gnosis_generation_heads(page_id) ON DELETE CASCADE,
  revision TEXT NOT NULL, start_byte INTEGER NOT NULL, end_byte INTEGER NOT NULL, quote_hash TEXT NOT NULL,
  readers TEXT[] NOT NULL DEFAULT '{}', PRIMARY KEY(page_id, revision, start_byte, end_byte, quote_hash)
);

CREATE TABLE IF NOT EXISTS gnosis_grants (
  page_id BIGINT PRIMARY KEY REFERENCES gnosis_generation_heads(page_id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT false, purpose TEXT NOT NULL, classification TEXT NOT NULL,
  grant_id UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(), intent_epoch BIGINT NOT NULL DEFAULT 1,
  profile_version UUID NOT NULL,
  profile TEXT NOT NULL, recipe_hash TEXT NOT NULL, schema_hash TEXT NOT NULL, vectors_hash TEXT NOT NULL,
  route_hash TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
  budget INTEGER NOT NULL CHECK (budget >= 0), reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  spent INTEGER NOT NULL DEFAULT 0 CHECK (spent >= 0), CHECK (reserved + spent <= budget)
);

CREATE TABLE IF NOT EXISTS gnosis_scans (
  profile TEXT PRIMARY KEY, incarnation UUID REFERENCES sources(incarnation) ON DELETE CASCADE,
  cursor_id BIGINT NOT NULL DEFAULT 0, high_water BIGINT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS gnosis_scans_incarnation ON gnosis_scans(incarnation);

CREATE TABLE IF NOT EXISTS gnosis_work (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  page_id BIGINT NOT NULL REFERENCES gnosis_generation_heads(page_id) ON DELETE CASCADE,
  work_key TEXT NOT NULL UNIQUE, epoch BIGINT NOT NULL, revision UUID NOT NULL, input_hash TEXT NOT NULL,
  grant_pin TEXT NOT NULL, expected_head INTEGER NOT NULL,
  target UUID REFERENCES gnosis_idea_policies(idea_id) ON DELETE CASCADE, base_digest TEXT,
  retry_of UUID UNIQUE REFERENCES gnosis_work(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('pending', 'leased', 'sent', 'held', 'proposed', 'complete_zero', 'accepted', 'rejected')),
  reason TEXT, lease_token UUID, lease_until TIMESTAMPTZ, payload JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((state = 'proposed') IS NOT TRUE OR payload IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS gnosis_work_page ON gnosis_work(page_id, epoch);
CREATE INDEX IF NOT EXISTS gnosis_work_active ON gnosis_work(page_id, created_at) WHERE state IN ('pending', 'sent', 'leased', 'proposed');
CREATE INDEX IF NOT EXISTS gnosis_work_target ON gnosis_work(target);

CREATE TABLE IF NOT EXISTS gnosis_actions (
  page_id BIGINT NOT NULL REFERENCES gnosis_generation_heads(page_id) ON DELETE CASCADE,
  actor TEXT NOT NULL, request_id UUID NOT NULL, kind TEXT NOT NULL, pin TEXT NOT NULL,
  work_id UUID NOT NULL REFERENCES gnosis_work(id) ON DELETE CASCADE, recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(actor, request_id)
);
CREATE INDEX IF NOT EXISTS gnosis_actions_page ON gnosis_actions(page_id);
CREATE INDEX IF NOT EXISTS gnosis_actions_work ON gnosis_actions(work_id);

CREATE TABLE IF NOT EXISTS gnosis_attempts (
  work_id UUID NOT NULL REFERENCES gnosis_work(id) ON DELETE CASCADE,
  stage TEXT NOT NULL CHECK (stage IN ('extract', 'rewrite', 'rate')),
  target TEXT NOT NULL, input_hash TEXT NOT NULL, input_ref UUID NOT NULL DEFAULT gen_random_uuid(),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'sent', 'replied', 'completed', 'skipped', 'failed', 'unknown')),
  receipt JSONB, response JSONB, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(work_id, stage, target), UNIQUE(input_ref)
);

CREATE TABLE IF NOT EXISTS gnosis_previews (
  pin TEXT PRIMARY KEY, page_id BIGINT NOT NULL REFERENCES gnosis_generation_heads(page_id) ON DELETE CASCADE,
  revision UUID NOT NULL, work_id UUID REFERENCES gnosis_work(id) ON DELETE CASCADE,
  expected_head INTEGER NOT NULL, restore_of INTEGER, payload JSONB NOT NULL, reviewed BOOLEAN NOT NULL,
  grant_pin TEXT NOT NULL,
  UNIQUE(page_id, pin)
);
CREATE INDEX IF NOT EXISTS gnosis_previews_work ON gnosis_previews(work_id);

CREATE TABLE IF NOT EXISTS gnosis_history (
  page_id BIGINT NOT NULL, generation INTEGER NOT NULL, pin TEXT NOT NULL, epoch BIGINT NOT NULL,
  actor TEXT NOT NULL, request_id UUID NOT NULL, decided_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(page_id, generation), UNIQUE(actor, request_id), UNIQUE(pin),
  FOREIGN KEY(page_id, pin) REFERENCES gnosis_previews(page_id, pin) ON DELETE CASCADE
);

CREATE OR REPLACE FUNCTION gnosis_track_policy() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.policy_version := OLD.policy_version + 1;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS gnosis_track_policy ON gnosis_generation_heads;
CREATE TRIGGER gnosis_track_policy BEFORE UPDATE OF reviewer, process_allowed, idea_allowed, processing_actor, attestation, annotation_pin ON gnosis_generation_heads
  FOR EACH ROW WHEN (
    NEW.reviewer IS DISTINCT FROM OLD.reviewer
    OR NEW.process_allowed IS DISTINCT FROM OLD.process_allowed
    OR NEW.idea_allowed IS DISTINCT FROM OLD.idea_allowed
    OR NEW.processing_actor IS DISTINCT FROM OLD.processing_actor
    OR NEW.attestation IS DISTINCT FROM OLD.attestation
    OR NEW.annotation_pin IS DISTINCT FROM OLD.annotation_pin
  ) EXECUTE FUNCTION gnosis_track_policy();
DROP TRIGGER IF EXISTS gnosis_idea_policy ON gnosis_idea_policies;
CREATE TRIGGER gnosis_idea_policy BEFORE UPDATE OF permitted, policy_ref, readers ON gnosis_idea_policies
  FOR EACH ROW WHEN (
    NEW.permitted IS DISTINCT FROM OLD.permitted
    OR NEW.policy_ref IS DISTINCT FROM OLD.policy_ref
    OR NEW.readers IS DISTINCT FROM OLD.readers
  ) EXECUTE FUNCTION gnosis_track_policy();

CREATE OR REPLACE FUNCTION gnosis_track_readers() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'gnosis_generation_heads' THEN
    NEW.reader_epoch := OLD.reader_epoch + 1;
    RETURN NEW;
  ELSIF TG_TABLE_NAME = 'gnosis_source_readers' THEN
    UPDATE gnosis_generation_heads SET reader_epoch = reader_epoch + 1 WHERE incarnation IN (OLD.incarnation, NEW.incarnation);
  ELSE
    UPDATE gnosis_generation_heads SET reader_epoch = reader_epoch + 1 WHERE page_id IN (OLD.page_id, NEW.page_id);
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS gnosis_page_acl ON gnosis_generation_heads;
CREATE TRIGGER gnosis_page_acl BEFORE UPDATE OF page_readers ON gnosis_generation_heads
  FOR EACH ROW WHEN (NEW.page_readers IS DISTINCT FROM OLD.page_readers) EXECUTE FUNCTION gnosis_track_readers();
DROP TRIGGER IF EXISTS gnosis_source_acl ON gnosis_source_readers;
CREATE TRIGGER gnosis_source_acl AFTER INSERT OR UPDATE OR DELETE ON gnosis_source_readers
  FOR EACH ROW EXECUTE FUNCTION gnosis_track_readers();
DROP TRIGGER IF EXISTS gnosis_span_acl ON gnosis_span_readers;
CREATE TRIGGER gnosis_span_acl AFTER INSERT OR UPDATE OR DELETE ON gnosis_span_readers
  FOR EACH ROW EXECUTE FUNCTION gnosis_track_readers();

CREATE OR REPLACE FUNCTION gnosis_track_grant() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.grant_id := gen_random_uuid();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS gnosis_track_grant ON gnosis_grants;
CREATE TRIGGER gnosis_track_grant BEFORE UPDATE OF enabled, purpose, classification, profile, profile_version, recipe_hash,
  schema_hash, vectors_hash, route_hash, expires_at, budget, intent_epoch ON gnosis_grants
  FOR EACH ROW EXECUTE FUNCTION gnosis_track_grant();

CREATE OR REPLACE FUNCTION gnosis_refuse_rewrite() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'Private decisions are immutable';
END $$;
DROP TRIGGER IF EXISTS gnosis_immutable_preview ON gnosis_previews;
CREATE TRIGGER gnosis_immutable_preview BEFORE UPDATE ON gnosis_previews
  FOR EACH ROW EXECUTE FUNCTION gnosis_refuse_rewrite();
DROP TRIGGER IF EXISTS gnosis_immutable_event ON gnosis_history;
CREATE TRIGGER gnosis_immutable_event BEFORE UPDATE ON gnosis_history
  FOR EACH ROW EXECUTE FUNCTION gnosis_refuse_rewrite();
DROP TRIGGER IF EXISTS gnosis_immutable_action ON gnosis_actions;
CREATE TRIGGER gnosis_immutable_action BEFORE UPDATE ON gnosis_actions
  FOR EACH ROW EXECUTE FUNCTION gnosis_refuse_rewrite();
DROP TRIGGER IF EXISTS gnosis_immutable_annotation ON gnosis_annotations;
CREATE TRIGGER gnosis_immutable_annotation BEFORE UPDATE ON gnosis_annotations
  FOR EACH ROW EXECUTE FUNCTION gnosis_refuse_rewrite();
DROP TRIGGER IF EXISTS gnosis_immutable_proposal ON gnosis_work;
CREATE TRIGGER gnosis_immutable_proposal BEFORE UPDATE ON gnosis_work
  FOR EACH ROW WHEN (
    OLD.payload IS NOT NULL AND (
      OLD.payload IS DISTINCT FROM NEW.payload
      OR OLD.page_id IS DISTINCT FROM NEW.page_id
      OR OLD.expected_head IS DISTINCT FROM NEW.expected_head
      OR OLD.revision IS DISTINCT FROM NEW.revision
      OR OLD.grant_pin IS DISTINCT FROM NEW.grant_pin
      OR OLD.epoch IS DISTINCT FROM NEW.epoch
    )
  ) EXECUTE FUNCTION gnosis_refuse_rewrite();

REVOKE ALL ON ${privateTables.join(', ')} FROM PUBLIC;

DO $rls$
DECLARE
  target TEXT;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_roles pr
    WHERE pg_has_role(current_user, pr.oid, 'USAGE') AND (pr.rolbypassrls OR pr.rolsuper)
  ) THEN
    FOREACH target IN ARRAY ARRAY[${RLS_TABLE_ARRAY}] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                     WHERE n.nspname = current_schema() AND c.relname = target AND c.relrowsecurity) THEN
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', target);
      END IF;
    END LOOP;
  END IF;
END $rls$;

ALTER TABLE pages ADD COLUMN IF NOT EXISTS body_change_epoch BIGINT NOT NULL DEFAULT 1;

CREATE OR REPLACE FUNCTION gnosis_track_origin() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.body_change_epoch IS DISTINCT FROM OLD.body_change_epoch THEN
    RAISE EXCEPTION 'Page body epoch is maintained by the database';
  END IF;
  NEW.body_change_epoch := OLD.body_change_epoch + 1;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS gnosis_track_origin ON pages;
CREATE TRIGGER gnosis_track_origin BEFORE UPDATE ON pages
  FOR EACH ROW WHEN (
    NEW.body_change_epoch IS DISTINCT FROM OLD.body_change_epoch
    OR NEW.body_generation IS DISTINCT FROM OLD.body_generation
    OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at
    OR NEW.source_id IS DISTINCT FROM OLD.source_id
    OR NEW.compiled_truth IS DISTINCT FROM OLD.compiled_truth
  ) EXECUTE FUNCTION gnosis_track_origin();
`;

export const GNOSIS_PRIVATE_ROLLBACK_SQL = `
DROP TRIGGER IF EXISTS gnosis_track_origin ON pages;
DROP TRIGGER IF EXISTS gnosis_fence_classic ON sources;
UPDATE sources SET config = config - 'gnosis_profile' WHERE config ? 'gnosis_profile';
DROP TABLE IF EXISTS
  gnosis_history,
  gnosis_previews,
  gnosis_attempts,
  gnosis_actions,
  gnosis_work,
  gnosis_scans,
  gnosis_grants,
  gnosis_span_readers,
  gnosis_source_readers,
  gnosis_annotations,
  gnosis_idea_policies,
  gnosis_generation_heads,
  gnosis_profiles
  CASCADE;
DROP FUNCTION IF EXISTS
  gnosis_refuse_rewrite(),
  gnosis_track_grant(),
  gnosis_track_readers(),
  gnosis_track_policy(),
  gnosis_track_origin(),
  gnosis_fence_classic();
ALTER TABLE pages DROP COLUMN IF EXISTS body_change_epoch;
`;
