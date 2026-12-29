-- What `gbrain engine shadow start` put into a Postgres brain's database, for tests of the cleanup that `gbrain engine shadow stop` does.
-- Recorded from src/shadow/writer-hooks.ts and src/shadow/capture-hooks.ts at the tag archive/legacy-rust-engine, on schema version 358.
-- The one change: the writer hook's CREATE TRIGGER statement, one per table in the recording, is a loop over the brain's tables.

DO $hooks$ DECLARE t text; BEGIN
  FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND c.relname NOT IN ('engine_writer_coverage_gaps', 'engine_writer_observations', 'engine_writer_sessions') ORDER BY 1
  LOOP
    EXECUTE format('CREATE TRIGGER gbrain_writer_note AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION gbrain_note_writer()', t);
  END LOOP;
END $hooks$;

CREATE UNLOGGED TABLE IF NOT EXISTS engine_shadow_row_images (
  seq BIGINT GENERATED ALWAYS AS IDENTITY,
  xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  rel TEXT NOT NULL,
  op TEXT NOT NULL,
  key TEXT NOT NULL,
  alt TEXT[] NOT NULL DEFAULT '{}',
  old JSONB,
  n JSONB
);
CREATE INDEX IF NOT EXISTS idx_engine_shadow_row_images_xid ON engine_shadow_row_images (xid);
CREATE INDEX IF NOT EXISTS idx_engine_shadow_row_images_key ON engine_shadow_row_images (rel, key);
CREATE INDEX IF NOT EXISTS idx_engine_shadow_row_images_alt ON engine_shadow_row_images USING gin (alt);
CREATE TABLE IF NOT EXISTS engine_shadow_capture_state (
  one BOOLEAN PRIMARY KEY DEFAULT true CHECK (one),
  generation xid8 NOT NULL,
  floor_xid xid8
);
CREATE TABLE IF NOT EXISTS engine_shadow_capture_gaps (
  id BIGINT GENERATED ALWAYS AS IDENTITY,
  xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  code TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_engine_shadow_capture_gaps_xid ON engine_shadow_capture_gaps (xid);
CREATE SEQUENCE IF NOT EXISTS engine_shadow_capture_lost;
GRANT USAGE ON SEQUENCE engine_shadow_capture_lost TO PUBLIC;
COMMENT ON SEQUENCE engine_shadow_capture_lost IS 'GBRAIN:RLS_EXEMPT reason=shadow write capture, exists only while a shadow runs';
COMMENT ON TABLE engine_shadow_capture_gaps IS 'GBRAIN:RLS_EXEMPT reason=shadow write capture, exists only while a shadow runs; row-level security is always on, with an insert-only policy for writers';
COMMENT ON TABLE engine_shadow_row_images IS 'GBRAIN:RLS_EXEMPT reason=shadow write capture, exists only while a shadow runs; row-level security is always on, with an insert-only policy for writers';
COMMENT ON TABLE engine_shadow_capture_state IS 'GBRAIN:RLS_EXEMPT reason=shadow write capture, exists only while a shadow runs; row-level security is always on, with an insert-only policy for writers';
DO $rls$ BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('engine_shadow_capture_gaps')) THEN ALTER TABLE engine_shadow_capture_gaps ENABLE ROW LEVEL SECURITY; END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('engine_shadow_row_images')) THEN ALTER TABLE engine_shadow_row_images ENABLE ROW LEVEL SECURITY; END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('engine_shadow_capture_state')) THEN ALTER TABLE engine_shadow_capture_state ENABLE ROW LEVEL SECURITY; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('engine_shadow_row_images') AND polname = 'gbrain_shadow_capture_insert') THEN
    CREATE POLICY gbrain_shadow_capture_insert ON engine_shadow_row_images FOR INSERT TO PUBLIC WITH CHECK (true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('engine_shadow_capture_gaps') AND polname = 'gbrain_shadow_capture_insert') THEN
    CREATE POLICY gbrain_shadow_capture_insert ON engine_shadow_capture_gaps FOR INSERT TO PUBLIC WITH CHECK (true);
  END IF;
END $rls$;

DO $rv$ BEGIN EXECUTE format('REVOKE ALL ON TABLE engine_shadow_capture_gaps, engine_shadow_row_images, engine_shadow_capture_state FROM PUBLIC; REVOKE ALL ON SEQUENCE %s, %s FROM PUBLIC; REVOKE SELECT, UPDATE ON SEQUENCE engine_shadow_capture_lost FROM PUBLIC', pg_get_serial_sequence('engine_shadow_row_images', 'seq'), pg_get_serial_sequence('engine_shadow_capture_gaps', 'id')); END $rv$;

CREATE OR REPLACE FUNCTION gbrain_shadow_capture() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, "public", pg_temp SET lock_timeout = '50ms' AS $fn$
DECLARE
  me text;
  cur text;
  n integer := 0;
BEGIN
  -- A statement that changed no row adds nothing and takes no subtransaction.
  IF TG_OP = 'INSERT' THEN IF NOT EXISTS (SELECT 1 FROM gbrain_new) THEN RETURN NULL; END IF;
  ELSIF TG_OP IN ('UPDATE', 'DELETE') THEN IF NOT EXISTS (SELECT 1 FROM gbrain_old) THEN RETURN NULL; END IF;
  END IF;
  me := pg_current_xact_id()::text;
  cur := coalesce(current_setting('gbrain.shadow_capture_n', true), '');
  IF split_part(cur, ':', 1) = me THEN n := split_part(cur, ':', 2)::integer; END IF;
  IF n > 32 THEN RETURN NULL; END IF;
  -- Counted outside the block below, transaction-local: a savepoint the writer rolls back takes the count back with its subtransactions.
  PERFORM set_config('gbrain.shadow_capture_n', me || ':' || (n + 1), true);
  BEGIN
    -- NOWAIT: a lock someone else holds on the side table is 55P03 at once (a gap), never a wait that a statement_timeout turns into a failed save.
    LOCK TABLE engine_shadow_row_images IN ROW EXCLUSIVE MODE NOWAIT;
    IF n = 32 THEN
      INSERT INTO engine_shadow_row_images (rel, op, key) VALUES (TG_TABLE_NAME, 'C', '');
    ELSIF TG_OP = 'TRUNCATE' THEN
      INSERT INTO engine_shadow_row_images (rel, op, key) VALUES (TG_TABLE_NAME, 'T', '');
    ELSE
      IF TG_TABLE_NAME = 'sources' THEN
        IF TG_OP = 'INSERT' THEN
          INSERT INTO engine_shadow_row_images (rel, op, key, alt, old, n) SELECT 'sources', 'I', x.id::text, array_remove(ARRAY[]::text[], NULL), NULL, jsonb_build_object('id', x.id) FROM gbrain_new x;
        ELSIF TG_OP = 'UPDATE' THEN
          INSERT INTO engine_shadow_row_images (rel, op, key, alt, old, n) SELECT 'sources', 'U', coalesce(o.id::text, x.id::text), array_remove(ARRAY[]::text[] || ARRAY[]::text[], NULL),
            CASE WHEN o.id IS NULL THEN NULL ELSE to_jsonb(o) END, CASE WHEN x.id IS NULL THEN NULL ELSE jsonb_build_object('id', x.id) END
            FROM gbrain_old o FULL JOIN gbrain_new x ON x.id = o.id;
        ELSE
          INSERT INTO engine_shadow_row_images (rel, op, key, alt, old, n) SELECT 'sources', 'D', o.id::text, array_remove(ARRAY[]::text[], NULL), to_jsonb(o), NULL FROM gbrain_old o;
        END IF;
      END IF;
      IF TG_TABLE_NAME = 'pages' THEN
        IF TG_OP = 'INSERT' THEN
          INSERT INTO engine_shadow_row_images (rel, op, key, alt, old, n) SELECT 'pages', 'I', x.id::text, array_remove(ARRAY[x.source_id::text || chr(31) || x.slug::text], NULL), NULL, jsonb_build_object('id', x.id, 'source_id', x.source_id, 'slug', x.slug, 'knowledge_revision', x.knowledge_revision, 'updated_at', x.updated_at) FROM gbrain_new x;
        ELSIF TG_OP = 'UPDATE' THEN
          INSERT INTO engine_shadow_row_images (rel, op, key, alt, old, n) SELECT 'pages', 'U', coalesce(o.id::text, x.id::text), array_remove(ARRAY[o.source_id::text || chr(31) || o.slug::text] || ARRAY[x.source_id::text || chr(31) || x.slug::text], NULL),
            CASE WHEN o.id IS NULL THEN NULL ELSE to_jsonb(o) - 'search_vector' END, CASE WHEN x.id IS NULL THEN NULL ELSE jsonb_build_object('id', x.id, 'source_id', x.source_id, 'slug', x.slug, 'knowledge_revision', x.knowledge_revision, 'updated_at', x.updated_at) END
            FROM gbrain_old o FULL JOIN gbrain_new x ON x.id = o.id;
        ELSE
          INSERT INTO engine_shadow_row_images (rel, op, key, alt, old, n) SELECT 'pages', 'D', o.id::text, array_remove(ARRAY[o.source_id::text || chr(31) || o.slug::text], NULL), to_jsonb(o) - 'search_vector', NULL FROM gbrain_old o;
        END IF;
      END IF;
      IF TG_TABLE_NAME = 'links' THEN
        IF TG_OP = 'INSERT' THEN
          INSERT INTO engine_shadow_row_images (rel, op, key, alt, old, n) SELECT 'links', 'I', x.id::text, array_remove(ARRAY[x.from_page_id::text, x.to_page_id::text, x.origin_page_id::text], NULL), NULL, jsonb_build_object('id', x.id) FROM gbrain_new x;
        ELSIF TG_OP = 'UPDATE' THEN
          INSERT INTO engine_shadow_row_images (rel, op, key, alt, old, n) SELECT 'links', 'U', coalesce(o.id::text, x.id::text), array_remove(ARRAY[o.from_page_id::text, o.to_page_id::text, o.origin_page_id::text] || ARRAY[x.from_page_id::text, x.to_page_id::text, x.origin_page_id::text], NULL),
            CASE WHEN o.id IS NULL THEN NULL ELSE to_jsonb(o) END, CASE WHEN x.id IS NULL THEN NULL ELSE jsonb_build_object('id', x.id) END
            FROM gbrain_old o FULL JOIN gbrain_new x ON x.id = o.id;
        ELSE
          INSERT INTO engine_shadow_row_images (rel, op, key, alt, old, n) SELECT 'links', 'D', o.id::text, array_remove(ARRAY[o.from_page_id::text, o.to_page_id::text, o.origin_page_id::text], NULL), to_jsonb(o), NULL FROM gbrain_old o;
        END IF;
      END IF;
      IF TG_TABLE_NAME = 'page_projection_jobs' THEN
        IF TG_OP = 'INSERT' THEN
          INSERT INTO engine_shadow_row_images (rel, op, key, alt, old, n) SELECT 'page_projection_jobs', 'I', x.source_incarnation::text || chr(31) || x.slug::text, array_remove(ARRAY[x.slug::text], NULL), NULL, NULL::jsonb FROM gbrain_new x;
        ELSIF TG_OP = 'UPDATE' THEN
          INSERT INTO engine_shadow_row_images (rel, op, key, alt, old, n) SELECT 'page_projection_jobs', 'U', coalesce(o.source_incarnation::text || chr(31) || o.slug::text, x.source_incarnation::text || chr(31) || x.slug::text), array_remove(ARRAY[o.slug::text] || ARRAY[x.slug::text], NULL),
            CASE WHEN o.source_incarnation IS NULL THEN NULL ELSE to_jsonb(o) END, CASE WHEN x.source_incarnation IS NULL THEN NULL ELSE NULL::jsonb END
            FROM gbrain_old o FULL JOIN gbrain_new x ON x.source_incarnation = o.source_incarnation AND x.slug = o.slug;
        ELSE
          INSERT INTO engine_shadow_row_images (rel, op, key, alt, old, n) SELECT 'page_projection_jobs', 'D', o.source_incarnation::text || chr(31) || o.slug::text, array_remove(ARRAY[o.slug::text], NULL), to_jsonb(o), NULL FROM gbrain_old o;
        END IF;
      END IF;
      IF TG_TABLE_NAME = 'fact_withdrawals' THEN
        IF TG_OP = 'INSERT' THEN
          INSERT INTO engine_shadow_row_images (rel, op, key, alt, old, n) SELECT 'fact_withdrawals', 'I', x.source_id::text, array_remove(ARRAY[x.subject::text], NULL), NULL, NULL::jsonb FROM gbrain_new x;
        ELSIF TG_OP = 'UPDATE' THEN
          INSERT INTO engine_shadow_row_images (rel, op, key, alt, old, n) SELECT 'fact_withdrawals', 'U', coalesce(o.source_id::text, x.source_id::text), array_remove(ARRAY[o.subject::text] || ARRAY[x.subject::text], NULL),
            CASE WHEN o.source_id IS NULL THEN NULL ELSE NULL::jsonb END, CASE WHEN x.source_id IS NULL THEN NULL ELSE NULL::jsonb END
            FROM gbrain_old o FULL JOIN gbrain_new x ON x.source_id = o.source_id AND x.visibility = o.visibility AND x.subject = o.subject AND x.fact_hash = o.fact_hash;
        ELSE
          INSERT INTO engine_shadow_row_images (rel, op, key, alt, old, n) SELECT 'fact_withdrawals', 'D', o.source_id::text, array_remove(ARRAY[o.subject::text], NULL), NULL::jsonb, NULL FROM gbrain_old o;
        END IF;
      END IF;
      IF TG_TABLE_NAME = 'fact_purges' THEN
        IF TG_OP = 'INSERT' THEN
          INSERT INTO engine_shadow_row_images (rel, op, key, alt, old, n) SELECT 'fact_purges', 'I', x.source_id::text, array_remove(ARRAY[x.subject::text], NULL), NULL, NULL::jsonb FROM gbrain_new x;
        ELSIF TG_OP = 'UPDATE' THEN
          INSERT INTO engine_shadow_row_images (rel, op, key, alt, old, n) SELECT 'fact_purges', 'U', coalesce(o.source_id::text, x.source_id::text), array_remove(ARRAY[o.subject::text] || ARRAY[x.subject::text], NULL),
            CASE WHEN o.source_id IS NULL THEN NULL ELSE NULL::jsonb END, CASE WHEN x.source_id IS NULL THEN NULL ELSE NULL::jsonb END
            FROM gbrain_old o FULL JOIN gbrain_new x ON x.source_id = o.source_id AND x.visibility = o.visibility AND x.subject = o.subject AND x.fact_hash = o.fact_hash;
        ELSE
          INSERT INTO engine_shadow_row_images (rel, op, key, alt, old, n) SELECT 'fact_purges', 'D', o.source_id::text, array_remove(ARRAY[o.subject::text], NULL), NULL::jsonb, NULL FROM gbrain_old o;
        END IF;
      END IF;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    BEGIN
      LOCK TABLE engine_shadow_capture_gaps IN ROW EXCLUSIVE MODE NOWAIT;
      INSERT INTO engine_shadow_capture_gaps (code) VALUES (SQLSTATE);
    EXCEPTION WHEN OTHERS THEN
      BEGIN PERFORM nextval('engine_shadow_capture_lost'); EXCEPTION WHEN OTHERS THEN NULL; END; -- not rolled back with the write: the reader sees the loss
      RAISE WARNING 'gbrain_shadow_capture: could not capture a write or record a gap (%)', SQLSTATE;
    END;
  END;
  RETURN NULL;
END
$fn$;

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_ins AFTER INSERT ON "public"."sources" REFERENCING NEW TABLE AS gbrain_new FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_upd AFTER UPDATE ON "public"."sources" REFERENCING OLD TABLE AS gbrain_old NEW TABLE AS gbrain_new FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_del AFTER DELETE ON "public"."sources" REFERENCING OLD TABLE AS gbrain_old FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_trunc AFTER TRUNCATE ON "public"."sources" FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

ALTER TABLE "public"."sources" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_ins;

ALTER TABLE "public"."sources" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_upd;

ALTER TABLE "public"."sources" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_del;

ALTER TABLE "public"."sources" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_trunc;

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_ins AFTER INSERT ON "public"."pages" REFERENCING NEW TABLE AS gbrain_new FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_upd AFTER UPDATE ON "public"."pages" REFERENCING OLD TABLE AS gbrain_old NEW TABLE AS gbrain_new FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_del AFTER DELETE ON "public"."pages" REFERENCING OLD TABLE AS gbrain_old FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_trunc AFTER TRUNCATE ON "public"."pages" FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

ALTER TABLE "public"."pages" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_ins;

ALTER TABLE "public"."pages" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_upd;

ALTER TABLE "public"."pages" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_del;

ALTER TABLE "public"."pages" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_trunc;

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_ins AFTER INSERT ON "public"."links" REFERENCING NEW TABLE AS gbrain_new FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_upd AFTER UPDATE ON "public"."links" REFERENCING OLD TABLE AS gbrain_old NEW TABLE AS gbrain_new FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_del AFTER DELETE ON "public"."links" REFERENCING OLD TABLE AS gbrain_old FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_trunc AFTER TRUNCATE ON "public"."links" FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

ALTER TABLE "public"."links" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_ins;

ALTER TABLE "public"."links" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_upd;

ALTER TABLE "public"."links" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_del;

ALTER TABLE "public"."links" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_trunc;

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_ins AFTER INSERT ON "public"."page_projection_jobs" REFERENCING NEW TABLE AS gbrain_new FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_upd AFTER UPDATE ON "public"."page_projection_jobs" REFERENCING OLD TABLE AS gbrain_old NEW TABLE AS gbrain_new FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_del AFTER DELETE ON "public"."page_projection_jobs" REFERENCING OLD TABLE AS gbrain_old FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_trunc AFTER TRUNCATE ON "public"."page_projection_jobs" FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

ALTER TABLE "public"."page_projection_jobs" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_ins;

ALTER TABLE "public"."page_projection_jobs" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_upd;

ALTER TABLE "public"."page_projection_jobs" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_del;

ALTER TABLE "public"."page_projection_jobs" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_trunc;

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_ins AFTER INSERT ON "public"."fact_withdrawals" REFERENCING NEW TABLE AS gbrain_new FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_upd AFTER UPDATE ON "public"."fact_withdrawals" REFERENCING OLD TABLE AS gbrain_old NEW TABLE AS gbrain_new FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_del AFTER DELETE ON "public"."fact_withdrawals" REFERENCING OLD TABLE AS gbrain_old FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_trunc AFTER TRUNCATE ON "public"."fact_withdrawals" FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

ALTER TABLE "public"."fact_withdrawals" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_ins;

ALTER TABLE "public"."fact_withdrawals" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_upd;

ALTER TABLE "public"."fact_withdrawals" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_del;

ALTER TABLE "public"."fact_withdrawals" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_trunc;

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_ins AFTER INSERT ON "public"."fact_purges" REFERENCING NEW TABLE AS gbrain_new FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_upd AFTER UPDATE ON "public"."fact_purges" REFERENCING OLD TABLE AS gbrain_old NEW TABLE AS gbrain_new FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_del AFTER DELETE ON "public"."fact_purges" REFERENCING OLD TABLE AS gbrain_old FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

CREATE OR REPLACE TRIGGER gbrain_shadow_capture_trunc AFTER TRUNCATE ON "public"."fact_purges" FOR EACH STATEMENT EXECUTE FUNCTION "public".gbrain_shadow_capture();

ALTER TABLE "public"."fact_purges" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_ins;

ALTER TABLE "public"."fact_purges" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_upd;

ALTER TABLE "public"."fact_purges" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_del;

ALTER TABLE "public"."fact_purges" ENABLE ALWAYS TRIGGER gbrain_shadow_capture_trunc;

INSERT INTO engine_shadow_capture_state (one, generation, floor_xid) VALUES (true, pg_current_xact_id(), NULL) ON CONFLICT (one) DO UPDATE SET generation = EXCLUDED.generation;

INSERT INTO engine_shadow_row_images (rel, op, key) VALUES ('', 'M', '');
