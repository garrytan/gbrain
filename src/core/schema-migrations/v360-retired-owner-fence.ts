import type { Migration } from './types.ts';

// #12976: persistence_brain.retired_hosts lists the machines `sources writer deactivate --retire-lost-owner` retired on a
// PGLite brain, and gbrain_guard_retired_owner refuses what such a machine needs to write: owning a worktree, submitting a
// journaled write, and ending one (a database-only write another machine queued included). It also keeps the text of the
// writes the retirement ended (`owner_retired`): dropping it needs `gbrain.retired_text`, which this release sets where its
// retention rules or a purge allow it. An older build knows neither the list nor the rule; it reads 55P03 as a busy receipt.
// gbrain_refuse_older_writer covers what a trigger can't tie to a machine: an older gbrain checks no list when it connects, so
// on a brain that ever retired an owner it may only read. This release says so on each connection.
// Fresh installs get the column, function and triggers from this migration (as v294), so column ordinals match.
const FENCE = `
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
`;

/** What an older gbrain still writes while it only reads: usage counts, caches, locks and progress. Every other table is closed to it. */
const BOOKKEEPING = ['page_retrievals','search_telemetry','query_cache','retrieval_events','retrieval_event_links','retrieval_event_pages','context_volunteer_events','session_context_state','access_read_log',
  'mcp_request_log','mcp_request_log_rollup','mcp_spend_log','mcp_spend_reservations','chat_usage_log','budget_ledger','budget_reservations','eval_candidates','eval_capture_failures','code_traversal_cache',
  'gbrain_cycle_locks','op_checkpoints','op_checkpoint_paths','extract_rollup_7d','page_facts_reconcile','ingest_log','planner_stats_deltas','planner_stats_state','persistence_consumers','persistence_local_writers'].map(name => `'${name}'`).join(',');

/** Only PGLite brains retire owners, so a shared Postgres brain pays nothing for this. */
const OLDER_WRITER = `
    CREATE OR REPLACE FUNCTION gbrain_refuse_older_writer() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
    BEGIN
      IF COALESCE(current_setting('gbrain.retired_owner_aware',true),'')='1' THEN RETURN NULL; END IF;
      IF EXISTS (SELECT 1 FROM persistence_brain WHERE retired_hosts<>'{}') THEN
        RAISE EXCEPTION 'owner_retired: this brain moved to another machine, and this gbrain is too old to write to it. Update gbrain on this computer; until then it can only read' USING ERRCODE='42501';
      END IF;
      RETURN NULL;
    END $$;
    DO $$ DECLARE t text; BEGIN
      FOR t IN SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' AND relname<>ALL(ARRAY[${BOOKKEEPING}]) ORDER BY relname LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS gbrain_older_writer ON %I', t);
        EXECUTE format('CREATE TRIGGER gbrain_older_writer BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH STATEMENT EXECUTE FUNCTION gbrain_refuse_older_writer()', t);
      END LOOP;
    END $$;
`;

export const v360: Migration = {
  version: 360,
  name: 'retired_owner_fence',
  idempotent: true,
  sql: FENCE,
  sqlFor: { pglite: FENCE + OLDER_WRITER },
};
