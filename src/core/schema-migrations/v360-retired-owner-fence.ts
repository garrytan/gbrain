import type { Migration } from './types.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// #12976: `gbrain sources writer deactivate --retire-lost-owner` ends the ownership of a machine a PGLite brain was moved
// away from, or of a machine lost to a shared Postgres brain. persistence_brain.retired_hosts lists those host ids, and
// gbrain_guard_retired_owner refuses what such a host needs to write: owning a worktree, submitting a journaled write, and
// committing one (a database-only one included). The one way back in
// is a transfer the current owner prepared (the worktree is draining), after which the host owns a live worktree again and
// both refusals stop. The triggers hold for older builds too, which know nothing of the list.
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
      IF TG_TABLE_NAME='persistence_requests' THEN
        IF TG_OP='INSERT' THEN host := NEW.admitter_host_id; ELSE host := NEW.consumer_host_id; END IF;
      ELSE
        host := NEW.owner_host_id;
        IF TG_OP='UPDATE' AND OLD.state='draining' THEN RETURN NEW; END IF;
      END IF;
      IF EXISTS (SELECT 1 FROM persistence_brain b WHERE host=ANY(b.retired_hosts))
        AND NOT EXISTS (SELECT 1 FROM persistence_worktrees w WHERE w.owner_host_id=host AND w.state<>'retired') THEN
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
      WHEN (NEW.state='committed' AND OLD.state<>'committed' AND NEW.consumer_host_id IS NOT NULL)
      EXECUTE FUNCTION gbrain_guard_retired_owner();
    DROP TRIGGER IF EXISTS gbrain_request_retired_admitter ON persistence_requests;
    CREATE TRIGGER gbrain_request_retired_admitter BEFORE INSERT ON persistence_requests FOR EACH ROW
      WHEN (NEW.admitter_host_id IS NOT NULL)
      EXECUTE FUNCTION gbrain_guard_retired_owner();
  `,
};
