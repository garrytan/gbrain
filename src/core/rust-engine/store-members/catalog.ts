/**
 * Catalog probes (internal/docs/designs/RUST_ENGINE_INTERFACES.md, "catalog probes (core)"): the doctor checks, migration
 * probes and session settings that ask Postgres about itself. The Rust store keeps no Postgres catalog, so each probe
 * either gets a fixed answer or answers from the capability of the family that owns the table it asks about.
 *
 * Each site keeps its SQL and asks `answersFromCatalog(engine)` first. That is true only for an engine that reports a
 * capability set without `raw_sql` (the Rust engine). An object without a capability set, such as a transaction handle
 * or a test fake, counts as raw SQL, so PGLite and Postgres run the same SQL as before.
 *
 * Nothing here is a store member: the answers need no store call. The module imports types only.
 */
import type { Capability, EngineCapabilities } from '../../engine-capabilities.ts';

/** True when the engine answers catalog probes from this module instead of running Postgres catalog SQL. */
export function answersFromCatalog(engine: object | null | undefined): boolean {
  const caps = (engine as { capabilities?: EngineCapabilities } | null | undefined)?.capabilities;
  return caps instanceof Set && !caps.has('raw_sql');
}

/** Whether the engine reports `capability`. False for an engine with no capability set. */
export function reportsCapability(engine: object, capability: Capability): boolean {
  const caps = (engine as { capabilities?: EngineCapabilities }).capabilities;
  return caps instanceof Set && caps.has(capability);
}

/**
 * A table the Rust store keeps whatever its family reports: every member that reads or writes it is served, but the
 * family's capability is held back by an unrelated member (test/engine-parity/trust-review-write-gate.test.ts pins that
 * each member of the table is in the store member table).
 */
const KEPT_BY_STORE = 'store' as const;

/**
 * The family capability that owns each table a `to_regclass` / `information_schema.tables` probe asks about. A table
 * whose family has no capability yet maps to null: the probe answers "absent" until that family lands and reports one.
 */
export const TABLE_CAPABILITY: Readonly<Record<string, Capability | typeof KEPT_BY_STORE | null>> = {
  link_relationships: 'links',
  links: 'links',
  facts: 'facts',
  fact_relink_attempts: 'facts',
  persistence_requests: 'persistence_journal',
  persistence_worktrees: 'persistence_journal',
  // The write gate's receipt and hold members are all served (members/facts.ts, store-members/trust-write-gate.ts), but
  // the `facts` capability is not reported while its two full-text index members still refuse, so these two tables are
  // present on Rust without it.
  write_gate_holds: KEPT_BY_STORE,
  write_gate_receipts: KEPT_BY_STORE,
  mcp_request_log_rollup: null,
};

/**
 * A family table "exists" on Rust only when its family reports its capability. The table name may carry a `public.`
 * schema prefix. A table this map does not name is absent: a probe never gets a "present" it did not earn.
 */
export function catalogTableExists(engine: object, table: string): boolean {
  const name = table.replace(/^public\./, '');
  const capability = TABLE_CAPABILITY[name];
  if (capability === KEPT_BY_STORE) return true;
  return capability != null && reportsCapability(engine, capability);
}

/** Why a doctor check about Postgres internals is skipped on this engine. */
export type CatalogSkipReason =
  | 'no_sql_functions'
  | 'no_relation_catalog'
  | 'no_planner'
  | 'no_jsonb_storage'
  | 'no_row_policies'
  | 'no_server_settings'
  | 'no_relation_sizes'
  | 'store_keyed_pages'
  | 'store_keyed_timeline'
  | 'utf8_store'
  | 'capability_not_reported';

const SKIP_TEXT: Readonly<Record<CatalogSkipReason, string>> = {
  no_sql_functions: 'the Rust store has no SQL functions',
  no_relation_catalog: 'the Rust store has no Postgres catalog, and the relation catalog (rust/catalog/relations.json) does not exist yet',
  no_planner: 'the Rust store has no query planner or Postgres indexes',
  no_jsonb_storage: 'the Rust store keeps no Postgres JSONB columns',
  no_row_policies: 'the Rust store has no row policies or event triggers',
  no_server_settings: 'the Rust store has no Postgres server settings',
  no_relation_sizes: 'the Rust store reports no table sizes, so the size is not measured',
  store_keyed_pages: 'the Rust store keys every page by source and slug itself, so there is no upsert index to check',
  store_keyed_timeline: 'the Rust store dedupes timeline entries by a store key, so there is no idx_timeline_dedup to check',
  utf8_store: 'the Rust store keeps all text as UTF-8 and has no server encoding',
  capability_not_reported: 'the engine does not report the capability this check needs',
};

/** The doctor check a skipped catalog probe reports: the PGLite skip shape (keyword-plan, vector-plan), never a pass. */
export interface CatalogSkipCheck {
  name: string;
  status: 'ok';
  message: string;
  details: { outcome: 'skipped'; reason: CatalogSkipReason; capability?: Capability };
}

export function catalogSkipCheck(name: string, reason: CatalogSkipReason, capability?: Capability): CatalogSkipCheck {
  const why = capability ? `${SKIP_TEXT[reason]} (${capability})` : SKIP_TEXT[reason];
  return {
    name,
    status: 'ok',
    message: `Skipped: not applicable on this engine; ${why}.`,
    details: capability ? { outcome: 'skipped', reason, capability } : { outcome: 'skipped', reason },
  };
}
