import type { Migration } from './types.ts';

// #12976: persistence_brain.retired_hosts lists the machines `sources writer deactivate --retire-lost-owner` retired on a
// PGLite brain, and gbrain_guard_retired_owner refuses what such a machine needs to write: owning a worktree, submitting a
// journaled write, and ending one (a database-only write another machine queued included). It also keeps the text of the
// writes the retirement ended (`owner_retired`): dropping it needs `gbrain.retired_text`, which this release sets where its
// retention rules or a purge allow it. An older build knows neither the list nor the rule; it reads 55P03 as a busy receipt.
// Fresh installs get the column, function and triggers from this migration (as v294), so column ordinals match.
export const v360: Migration = {
  version: 360,
  name: 'retired_owner_fence',
  idempotent: true,
  sql: `
    ALTER TABLE persistence_brain ADD COLUMN IF NOT EXISTS retired_hosts uuid[] NOT NULL DEFAULT '{}';
    CREATE OR REPLACE FUNCTION gbrain_guard_retired_owner() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
    DECLARE
      host uuid;
    BEGIN
      IF TG_TABLE_NAME='persistence_worktrees' THEN host := NEW.owner_host_id;
      ELSIF TG_OP='INSERT' THEN host := NEW.admitter_host_id;
      ELSIF NEW.compacted THEN
        IF current_setting('gbrain.retired_text',true) IS DISTINCT FROM 'drop' THEN
          RAISE EXCEPTION 'owner_retired: the text of this write is kept for gbrain repair failed-writes' USING ERRCODE='55P03';
        END IF;
        RETURN NEW;
      ELSE host := COALESCE(NEW.consumer_host_id,(NEW.error_detail->'attempt'->>'consumer_host_id')::uuid);
      END IF;
      IF EXISTS (SELECT 1 FROM persistence_brain b WHERE host=ANY(b.retired_hosts)) THEN
        RAISE EXCEPTION 'owner_retired: this host no longer owns this brain' USING ERRCODE='42501';
      END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS gbrain_worktree_retired_owner ON persistence_worktrees;
    CREATE TRIGGER gbrain_worktree_retired_owner BEFORE INSERT OR UPDATE OF owner_host_id ON persistence_worktrees FOR EACH ROW
      WHEN (NEW.owner_host_id IS NOT NULL)
      EXECUTE FUNCTION gbrain_guard_retired_owner();
    DROP TRIGGER IF EXISTS gbrain_request_retired_owner ON persistence_requests;
    CREATE TRIGGER gbrain_request_retired_owner BEFORE UPDATE OF state ON persistence_requests FOR EACH ROW
      WHEN (NEW.state<>OLD.state AND NEW.state IN ('committed','conflict','failed','cancelled'))
      EXECUTE FUNCTION gbrain_guard_retired_owner();
    DROP TRIGGER IF EXISTS gbrain_request_retired_text ON persistence_requests;
    CREATE TRIGGER gbrain_request_retired_text BEFORE UPDATE OF compacted ON persistence_requests FOR EACH ROW
      WHEN (NEW.compacted AND NOT OLD.compacted AND OLD.error_code='owner_retired')
      EXECUTE FUNCTION gbrain_guard_retired_owner();
    DROP TRIGGER IF EXISTS gbrain_request_retired_admitter ON persistence_requests;
    CREATE TRIGGER gbrain_request_retired_admitter BEFORE INSERT ON persistence_requests FOR EACH ROW
      WHEN (NEW.admitter_host_id IS NOT NULL)
      EXECUTE FUNCTION gbrain_guard_retired_owner();
  `,
};
