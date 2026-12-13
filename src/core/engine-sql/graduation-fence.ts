/**
 * Installs the graduation write fence: `gbrain_graduation_fence` as a statement-level BEFORE INSERT OR UPDATE OR DELETE OR
 * TRUNCATE trigger, `ENABLE ALWAYS` so it also fires under `session_replication_role = replica`, on every ordinary table, partitioned
 * parent and partition leaf of the current schema (a statement trigger on a parent does not fire for a write made directly to a leaf, and
 * a leaf takes writes on its own). Idempotent: repairs missing triggers and ones not set to ALWAYS. Both the
 * graduation target (persistence/graduation-schema.ts) and the engine swap's fence (engine-swap/fence.ts) run it.
 *
 * A partition of a current-schema partitioned table, at any level, that is a foreign table or lives in another schema cannot be
 * fenced here (the fence puts triggers on ordinary and partitioned tables of the current schema only) yet the parent reads it, so
 * the install refuses it (fails closed) and the fence status reports it unfenced.
 */
import type { BrainEngine } from '../engine.ts';

const FENCE_TRIGGER = 'gbrain_graduation_fence';
const FENCED_TABLES_SQL = `SELECT c.oid AS relid, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = current_schema() AND c.relkind IN ('r','p')`;

const FOREIGN_LEAVES_SQL = `WITH RECURSIVE tree AS (
    SELECT i.inhrelid AS relid FROM pg_inherits i
      JOIN pg_class l ON l.oid = i.inhrelid AND l.relispartition
      JOIN pg_class p ON p.oid = i.inhparent AND p.relkind = 'p'
      JOIN pg_namespace pn ON pn.oid = p.relnamespace
      WHERE pn.nspname = current_schema()
    UNION
    SELECT i.inhrelid FROM pg_inherits i JOIN tree t ON i.inhparent = t.relid
      JOIN pg_class l ON l.oid = i.inhrelid AND l.relispartition)
  SELECT ln.nspname || '.' || l.relname AS leaf FROM tree t
  JOIN pg_class l ON l.oid = t.relid
  JOIN pg_namespace ln ON ln.oid = l.relnamespace
  WHERE l.relkind = 'f' OR ln.nspname <> current_schema() ORDER BY (ln.nspname || '.' || l.relname) COLLATE "C"`;

/**
 * The partitions (`schema.table`) of the current schema's partitioned tables, at any level, that the fence cannot cover: a foreign
 * table in any schema, or a table in another schema. In byte order.
 */
export async function foreignPartitionLeaves(target: Pick<BrainEngine, 'executeRaw'>): Promise<string[]> {
  return (await target.executeRaw<{ leaf: string }>(FOREIGN_LEAVES_SQL)).map(r => r.leaf);
}

/** `refuse` builds the error for leaves the fence cannot cover (the engine swap passes its typed refusal); a plain Error otherwise. */
export async function installFenceTriggers(target: Pick<BrainEngine, 'executeRaw'>, opts: { refuse?: (leaves: string[]) => Error } = {}): Promise<void> {
  const foreign = await foreignPartitionLeaves(target);
  if (foreign.length) throw opts.refuse?.(foreign) ?? new Error(`the write fence cannot cover ${foreign.length} partition leaf(s) that are foreign tables or in another schema: ${foreign.join(', ')}`);
  await target.executeRaw(`DO $install$ DECLARE r record; BEGIN
    FOR r IN ${FENCED_TABLES_SQL} LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = r.relid AND t.tgname = '${FENCE_TRIGGER}') THEN
        EXECUTE format('CREATE TRIGGER ${FENCE_TRIGGER} BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION gbrain_graduation_fence()', r.relname);
      END IF;
      EXECUTE format('ALTER TABLE %I ENABLE ALWAYS TRIGGER ${FENCE_TRIGGER}', r.relname);
    END LOOP; END $install$`);
}
