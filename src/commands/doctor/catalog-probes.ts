/**
 * Doctor-only compatibility for Postgres catalog checks on engines without raw SQL. These answers keep the existing
 * capability gates and explicit skips; they do not probe a store or claim a Postgres catalog exists. A handle or fake
 * without a Set keeps running its existing SQL path.
 *
 * Kept beside the doctor callers, not in the Rust store member registry: none of these helpers calls the store.
 */
import type { Capability, EngineCapabilities } from '../../core/engine-capabilities.ts';

/** True when doctor uses capability answers and skips instead of running Postgres catalog SQL. */
export function answersFromCatalog(engine: object | null | undefined): boolean {
  const caps = (engine as { capabilities?: EngineCapabilities } | null | undefined)?.capabilities;
  return caps instanceof Set && !caps.has('raw_sql');
}

/** Whether the engine reports `capability`. False for an engine with no capability set. */
export function reportsCapability(engine: object, capability: Capability): boolean {
  const caps = (engine as { capabilities?: EngineCapabilities }).capabilities;
  return caps instanceof Set && caps.has(capability);
}

/** Only the four table names these doctor checks probe; the mapping is unchanged from their capability gates. */
const TABLE_CAPABILITY: Readonly<Record<string, Capability>> = {
  facts: 'facts',
  fact_relink_attempts: 'facts',
  persistence_requests: 'persistence_journal',
  persistence_worktrees: 'persistence_journal',
};

/**
 * A family table "exists" on Rust only when its family reports its capability. The table name may carry a `public.`
 * schema prefix. A table this map does not name is absent: a probe never gets a "present" it did not earn.
 */
export function catalogTableExists(engine: object, table: string): boolean {
  const name = table.replace(/^public\./, '');
  const capability = TABLE_CAPABILITY[name];
  return capability != null && reportsCapability(engine, capability);
}

/** Why a doctor check about Postgres internals is skipped on this engine. */
export type CatalogSkipReason =
  | 'no_sql_functions'
  | 'no_relation_catalog'
  | 'no_planner'
  | 'no_jsonb_storage'
  | 'no_row_policies'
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
