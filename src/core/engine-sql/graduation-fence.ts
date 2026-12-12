/**
 * Installs the graduation write fence: `gbrain_graduation_fence` as a statement-level BEFORE INSERT OR UPDATE OR DELETE OR
 * TRUNCATE trigger, `ENABLE ALWAYS` so it also fires under `session_replication_role = replica`, on every ordinary table, partitioned
 * parent and partition leaf of the current schema (a statement trigger on a parent does not fire for a write made directly to a leaf, and
 * a leaf takes writes on its own). Idempotent: repairs missing triggers and ones not set to ALWAYS. Both the
 * graduation target (persistence/graduation-schema.ts) and the engine swap's fence (engine-swap/fence.ts) run it.
 */
import type { BrainEngine } from '../engine.ts';

const FENCE_TRIGGER = 'gbrain_graduation_fence';
const FENCED_TABLES_SQL = `SELECT c.oid AS relid, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = current_schema() AND c.relkind IN ('r','p')`;

export async function installFenceTriggers(target: Pick<BrainEngine, 'executeRaw'>): Promise<void> {
  await target.executeRaw(`DO $install$ DECLARE r record; BEGIN
    FOR r IN ${FENCED_TABLES_SQL} LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = r.relid AND t.tgname = '${FENCE_TRIGGER}') THEN
        EXECUTE format('CREATE TRIGGER ${FENCE_TRIGGER} BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION gbrain_graduation_fence()', r.relname);
      END IF;
      EXECUTE format('ALTER TABLE %I ENABLE ALWAYS TRIGGER ${FENCE_TRIGGER}', r.relname);
    END LOOP; END $install$`);
}
