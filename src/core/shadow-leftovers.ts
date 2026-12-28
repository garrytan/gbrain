/**
 * What shadow mode of the first Rust engine leaves in a Postgres brain's database, how to see it and how to remove it.
 *
 * `gbrain engine shadow start` puts two kinds of statement-level trigger on brain tables. The writer hook
 * (`gbrain_writer_note`) notes which connections write. The write capture
 * (`gbrain_shadow_capture_*`) copies old rows, page text included, into
 * `engine_shadow_row_images`. Neither expires: a shadow that died, or a brain whose gbrain no longer has shadow mode, keeps
 * writing them, and nothing trims the copies. `gbrain engine shadow stop` removes them through this module, and doctor's
 * `shadow_leftovers` check reports them through `readShadowLeftovers`, which only reads.
 *
 * The code that installed them is gone; the tag `archive/legacy-rust-engine` keeps it. The writer hook's function (`gbrain_note_writer`)
 * and tables (`engine_writer_*`) come from a schema migration; with no trigger calling it the function does nothing, so
 * they stay.
 */
import { isDeadlockError } from './deadlock-retry.ts';
import type { BrainEngine } from './engine.ts';
import { rethrowCapabilityRefusal } from './engine-capability-refusal.ts';
import { CAPTURE_COMMENT, CAPTURE_GAPS, CAPTURE_IMAGES } from './persistence/capture-scrub.ts';
import { isLockTimeoutError } from './retry-matcher.ts';

export const WRITER_HOOK_TRIGGER = 'gbrain_writer_note';
export const CAPTURE_STATE = 'engine_shadow_capture_state';
export const CAPTURE_TABLES: readonly string[] = [CAPTURE_GAPS, CAPTURE_IMAGES, CAPTURE_STATE];
/** Bumped (nextval, never rolled back) by a capture that could record neither an image nor a gap: the reader then breaks every window across the bump (pg-capture.ts windowBroken). */
export const CAPTURE_LOST = 'engine_shadow_capture_lost';
export const CAPTURE_OBJECTS: readonly string[] = [...CAPTURE_TABLES, CAPTURE_LOST];
/** Drop order for removal: images first (clears retained page bodies immediately, signals capture_off to readers, and keeps state + retention trim intact if dropping images hits lock_timeout), then state, gaps, and lost sequence. */
const CAPTURE_DROP_ORDER: readonly string[] = [CAPTURE_IMAGES, CAPTURE_STATE, CAPTURE_GAPS, CAPTURE_LOST];
export const CAPTURE_FUNCTION = 'gbrain_shadow_capture';
export const CAPTURE_TRIGGERS = { ins: 'gbrain_shadow_capture_ins', upd: 'gbrain_shadow_capture_upd', del: 'gbrain_shadow_capture_del', trunc: 'gbrain_shadow_capture_trunc' } as const;
/** The captured relations in canonical parent-before-child lock order (lockPageKeys: sources -> pages -> child tables). */
const CAPTURE_LOCK_ORDER: readonly string[] = ['sources', 'pages', 'links', 'page_projection_jobs', 'fact_withdrawals', 'fact_purges'];
/**
 * One key for every install, repair and removal of either kind of trigger, so none of them can interleave with another
 * (pg_advisory_xact_lock).
 */
export const HOOKS_LOCK = `pg_advisory_xact_lock(hashtext('gbrain_writer_hooks'))`;

export class CaptureUnavailable extends Error {
  code = 'capture_unavailable';
  constructor(why: string) { super(`write capture: ${why}`); }
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
/** A schema name as a quoted identifier (any name the server has: quotes doubled). */
export const quotedSchema = (schema: string): string => `"${schema.replace(/"/g, '""')}"`;
export const schemaOf = async (engine: Pick<BrainEngine, 'executeRaw'>): Promise<string> => {
  const [row] = await engine.executeRaw<{ s: string | null }>(`SELECT current_schema() AS s`);
  if (!row?.s) throw new CaptureUnavailable('no current schema');
  return row.s;
};
/** The capture tables in the brain's schema (current_schema(), never another schema on the search path) that are not the capture's own (no CAPTURE_COMMENT). */
export const foreignTables = async (engine: Pick<BrainEngine, 'executeRaw'>): Promise<string[]> =>
  (await engine.executeRaw<{ t: string }>(`SELECT t FROM unnest($1::text[]) t WHERE to_regclass(format('%I.%I', current_schema(), t)) IS NOT NULL
    AND coalesce(obj_description(to_regclass(format('%I.%I', current_schema(), t)), 'pg_class'), '') NOT LIKE $2 || '%'`, [[...CAPTURE_OBJECTS], CAPTURE_COMMENT])).map((r) => r.t);
export function quoted(name: string): string {
  if (!IDENTIFIER.test(name)) throw Object.assign(new Error(`capture hooks: unexpected table name ${JSON.stringify(name)}`), { code: 'capture_bad_name' });
  return `"${name}"`;
}

/** Tables of the current schema that carry a trigger of the writer hook's name, whatever its state (what removal drops). */
const HOOKED_SQL = `SELECT c.relname::text AS name FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema() AND t.tgname = $1 ORDER BY 1`;
/** Tables that carry a trigger of the writer hook's name, in any state. */
export async function listHookedTables(engine: Pick<BrainEngine, 'executeRaw'>): Promise<string[]> {
  return (await engine.executeRaw<{ name: string }>(HOOKED_SQL, [WRITER_HOOK_TRIGGER])).map(r => r.name);
}
/** The capture's own function in the brain's schema: its name, no arguments, and the capture's body (only it counts captures in gbrain.shadow_capture_n). */
export const OUR_FUNCTION_SQL = `SELECT p.oid FROM pg_proc p JOIN pg_namespace pn ON pn.oid = p.pronamespace
  WHERE pn.nspname = current_schema() AND p.proname = '${CAPTURE_FUNCTION}' AND p.pronargs = 0 AND p.prosrc LIKE '%gbrain.shadow_capture_n%'`;
/** The capture triggers in the brain's schema that call the capture's own function. */
export const OUR_TRIGGERS_SQL = `SELECT c.relname::text AS rel, t.tgname::text AS name FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace ns ON ns.oid = c.relnamespace
  WHERE ns.nspname = current_schema() AND t.tgname = ANY($1::text[]) AND NOT t.tgisinternal AND t.tgfoid IN (${OUR_FUNCTION_SQL})`;
/** Distinct relations in the brain's schema holding our capture triggers, in canonical lock order. */
const OUR_TRIGGER_RELATIONS_SQL = `SELECT rel FROM (
    SELECT DISTINCT c.relname::text AS rel FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace ns ON ns.oid = c.relnamespace
    WHERE ns.nspname = current_schema() AND t.tgname = ANY($1::text[]) AND NOT t.tgisinternal AND t.tgfoid IN (${OUR_FUNCTION_SQL})
  ) r ORDER BY coalesce(array_position($2::text[], r.rel), array_length($2::text[], 1) + 1), r.rel`;
/** Our capture triggers on one relation in the brain's schema. */
const OUR_REL_TRIGGERS_SQL = `SELECT t.tgname::text AS name FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace ns ON ns.oid = c.relnamespace
  WHERE ns.nspname = current_schema() AND c.relname = $2 AND t.tgname = ANY($1::text[]) AND NOT t.tgisinternal AND t.tgfoid IN (${OUR_FUNCTION_SQL}) ORDER BY 1`;
/** Our capture side tables and sequence present in the brain's schema (carrying CAPTURE_COMMENT), in drop order. */
const OUR_OBJECTS_SQL = `SELECT u.t FROM unnest($1::text[]) WITH ORDINALITY AS u(t, ord)
  WHERE to_regclass(format('%I.%I', current_schema(), u.t)) IS NOT NULL
    AND coalesce(obj_description(to_regclass(format('%I.%I', current_schema(), u.t)), 'pg_class'), '') LIKE $2 || '%'
  ORDER BY u.ord`;

/** A deadlock, or a lock that stayed taken: the transaction rolled back whole and can run again. */
export const isBrainBusy = (e: unknown): boolean => isDeadlockError(e) || isLockTimeoutError(e);

/** One short transaction under HOOKS_LOCK that gives up on a busy table after 5 seconds, run again when the brain was busy (3 tries in all). */
export async function withHooksLock<T>(engine: BrainEngine, run: (tx: BrainEngine) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await engine.transaction(async (tx) => {
        await tx.executeRaw(`SET LOCAL lock_timeout = '5s'`);
        await tx.executeRaw(`SELECT ${HOOKS_LOCK}`);
        return run(tx);
      });
    } catch (e) {
      rethrowCapabilityRefusal(e);
      if (attempt >= 3 || !isBrainBusy(e)) throw e;
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
}

/** What is left in the brain's schema. All zero and empty when shadow mode never ran here or was stopped. */
export interface ShadowLeftovers {
  /** Tables that carry the writer hook. */
  writer_hook_tables: number;
  /** Capture triggers that call the capture's own function. */
  capture_triggers: number;
  capture_function: boolean;
  /** The capture's own tables and sequence, by name. */
  capture_objects: string[];
}

/** Reads the catalog only: no brain table, no lock beyond a catalog read, no write. */
export async function readShadowLeftovers(engine: Pick<BrainEngine, 'executeRaw'>): Promise<ShadowLeftovers> {
  const [hooked, triggers, fn, objects] = [
    await listHookedTables(engine),
    await engine.executeRaw(OUR_TRIGGERS_SQL, [Object.values(CAPTURE_TRIGGERS)]),
    await engine.executeRaw(OUR_FUNCTION_SQL),
    await engine.executeRaw<{ t: string }>(OUR_OBJECTS_SQL, [[...CAPTURE_DROP_ORDER], CAPTURE_COMMENT]),
  ];
  return { writer_hook_tables: hooked.length, capture_triggers: triggers.length, capture_function: fn.length > 0, capture_objects: objects.map((r) => r.t) };
}

/**
 * Drops every writer hook in the catalog, one table per short transaction, so removal never holds ACCESS EXCLUSIVE on two
 * tables at once and cannot deadlock with a worker that reads them. Lists the catalog again until none is left, so a repair that
 * commits meanwhile is dropped too. Idempotent: what a failed run removed stays removed. Returns how many tables were hooked.
 */
export async function dropWriterHooks(engine: BrainEngine): Promise<number> {
  let removed = 0;
  for (let pass = 0; pass < 3; pass++) {
    for (const table of await listHookedTables(engine)) {
      removed += await withHooksLock(engine, async (tx) => {
        if (!(await listHookedTables(tx)).includes(table)) return 0;
        await tx.executeRaw(`DROP TRIGGER IF EXISTS ${WRITER_HOOK_TRIGGER} ON ${quoted(table)}`);
        // Coverage ends here, so the stretch until hooks return is unknown: record it in the same transaction as the first removal.
        // A table that cannot take the row leaves the eligibility read failing, which is NOT READY too, so it must not stop the removal.
        if (removed === 0) await tx.executeRaw(`DO $gap$ BEGIN INSERT INTO engine_writer_coverage_gaps (created_at, code) VALUES (clock_timestamp(), 'hooks_removed'); EXCEPTION WHEN OTHERS THEN NULL; END $gap$`);
        return 1;
      });
    }
  }
  if ((await listHookedTables(engine)).length > 0) throw new CaptureUnavailable('writer hooks reappeared while removing them');
  return removed;
}

/**
 * Drops the capture's own triggers (whatever the manifest says) and function, and the three tables and the sequence (only those that carry the capture's own comment), all in the brain's schema. Idempotent.
 * Drops triggers one relation per short transaction (canonical lock order) and each capture side object in its own short transaction so removal never holds ACCESS EXCLUSIVE on two relations at once and cannot deadlock with concurrent queries, lockPageKeys, or purge sweeps.
 */
export async function dropShadowCapture(engine: BrainEngine): Promise<number> {
  await schemaOf(engine);
  const hasOwnFunction = async (e: Pick<BrainEngine, 'executeRaw'>): Promise<boolean> => (await e.executeRaw(OUR_FUNCTION_SQL)).length > 0;
  let removed = 0;
  let functionDropped = false;
  for (let pass = 0; pass < 3 && !functionDropped; pass++) {
    const rels = (await engine.executeRaw<{ rel: string }>(OUR_TRIGGER_RELATIONS_SQL, [Object.values(CAPTURE_TRIGGERS), [...CAPTURE_LOCK_ORDER]])).map((r) => r.rel);
    for (const rel of rels) {
      removed += await withHooksLock(engine, async (tx) => {
        // Only the brain schema's own capture objects, schema-qualified: another schema on the search path, and an application's trigger or function of the same name, stay.
        const schema = quotedSchema(await schemaOf(tx));
        const ours = await tx.executeRaw<{ name: string }>(OUR_REL_TRIGGERS_SQL, [Object.values(CAPTURE_TRIGGERS), rel]);
        for (const t of ours) await tx.executeRaw(`DROP TRIGGER IF EXISTS ${quoted(t.name)} ON ${schema}.${quoted(rel)}`);
        return ours.length;
      });
    }
    if (!(await hasOwnFunction(engine))) { functionDropped = true; break; }
    functionDropped = await withHooksLock(engine, async (tx) => {
      const schema = quotedSchema(await schemaOf(tx));
      const remaining = await tx.executeRaw<{ rel: string; name: string }>(OUR_TRIGGERS_SQL, [Object.values(CAPTURE_TRIGGERS)]);
      if (remaining.length > 0) return false;
      if (await hasOwnFunction(tx)) await tx.executeRaw(`DROP FUNCTION ${schema}.${CAPTURE_FUNCTION}()`);
      return true;
    });
  }
  if (!functionDropped) throw new CaptureUnavailable('capture triggers reappeared while removing capture hooks');
  const ownObjects = new Set((await engine.executeRaw<{ t: string }>(OUR_OBJECTS_SQL, [[...CAPTURE_DROP_ORDER], CAPTURE_COMMENT])).map((r) => r.t));
  for (const t of CAPTURE_DROP_ORDER) {
    if (!ownObjects.has(t)) continue;
    await withHooksLock(engine, async (tx) => {
      if (await hasOwnFunction(tx)) throw new CaptureUnavailable('capture hooks reappeared while removing capture objects');
      const schema = quotedSchema(await schemaOf(tx));
      const foreign = new Set(await foreignTables(tx)); // a table of the same name that is not the capture's own stays
      if (!foreign.has(t)) await tx.executeRaw(`DROP ${t === CAPTURE_LOST ? 'SEQUENCE' : 'TABLE'} IF EXISTS ${schema}.${quoted(t)}`);
    });
  }
  return removed;
}
