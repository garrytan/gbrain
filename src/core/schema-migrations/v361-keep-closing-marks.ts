import type { Migration } from './types.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// A restore that leaves something undecided closes a source with a mark on its
// access_pending_coverage row (src/core/belief/closed-sources.ts), and only its
// owner opens it. An older binary on the same database obeys that row when it
// reads, but its folder-rule commands and its sync delete every 'invalid' row
// of a source, or delete and insert it again. This trigger keeps the mark in
// both cases and lets the statement succeed, so that sync goes on; a
// warning names the source and how its owner opens it. A row that
// also stands for a folder rule loses or gets just that part. The opening sets
// gbrain.open_closed_source in its own transaction. A source that is removed
// takes its rows along. No schema.sql mirror: like v283, this exists only
// through migrations. Provisional number: renumbered at the merge slot.
export const v361: Migration = {
  version: 361,
  name: 'keep_closing_marks',
  idempotent: true,
  sql: `
CREATE OR REPLACE FUNCTION gbrain_access_keep_closing_marks() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  marks JSONB;
  added JSONB;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.detail -> 'purge_replay' IS NULL THEN
      UPDATE access_pending_coverage c SET detail = NEW.detail
        WHERE c.source_id = NEW.source_id AND c.prefix = NEW.prefix AND c.reason = NEW.reason AND c.detail -> 'purge_replay' IS NOT NULL;
      IF FOUND THEN RETURN NULL; END IF;
    END IF;
    RETURN NEW;
  END IF;
  marks := OLD.detail -> 'purge_replay';
  IF marks IS NULL OR current_setting('gbrain.open_closed_source', true) = 'on'
    OR (NOT EXISTS (SELECT 1 FROM access_policy_state s WHERE s.source_id = OLD.source_id) AND NOT gbrain_access_state_unreadable()) THEN
    IF TG_OP <> 'DELETE' THEN RETURN NEW; END IF;
    IF marks IS NOT NULL THEN DELETE FROM config WHERE key = 'purge_replay.closed.' || OLD.source_id; END IF;
    RETURN OLD;
  END IF;
  added := CASE TG_OP WHEN 'UPDATE' THEN NEW.detail -> 'purge_replay' END;
  IF added IS NULL OR NOT added @> marks THEN
    RAISE WARNING 'Source % stays closed after a restore. Its owner opens it with a current version of gbrain: gbrain beliefs open', OLD.source_id;
  END IF;
  IF TG_OP = 'DELETE' THEN
    UPDATE access_pending_coverage c SET detail = jsonb_build_object('purge_replay', marks)
      WHERE c.source_id = OLD.source_id AND c.prefix = OLD.prefix AND c.reason = OLD.reason AND c.detail - 'purge_replay' <> '{}'::jsonb;
    RETURN NULL;
  END IF;
  IF jsonb_typeof(marks) <> 'object' THEN marks := jsonb_build_object('unread', marks); END IF;
  NEW.detail := CASE jsonb_typeof(NEW.detail) WHEN 'object' THEN NEW.detail ELSE '{}'::jsonb END
    || jsonb_build_object('purge_replay', marks || CASE jsonb_typeof(added) WHEN 'object' THEN added ELSE '{}'::jsonb END);
  RETURN NEW;
END
$fn$;
DROP TRIGGER IF EXISTS access_pending_coverage_keep_closing_marks ON access_pending_coverage;
CREATE TRIGGER access_pending_coverage_keep_closing_marks BEFORE INSERT OR UPDATE OR DELETE ON access_pending_coverage
  FOR EACH ROW EXECUTE FUNCTION gbrain_access_keep_closing_marks();
`,
};
