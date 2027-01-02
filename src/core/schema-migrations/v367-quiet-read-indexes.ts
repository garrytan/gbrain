import type { Migration } from './types.ts';
import { PERSISTENCE_REFUSED_INDEX, PERSISTENCE_REMEMBERED_FACT_INDEX } from '../persistence/schema.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// Three background reads went through rows they did not want, on every page save or status call: the two request reads
// described in persistence/schema.ts, and the search for the stored versions of a page that hold a facts fence
// (generations/fence-evidence.ts), which opened every stored version's text. Each index holds only the rows its read can
// return. Every read works without its index, only slower. Postgres builds each CONCURRENTLY outside a transaction, one
// at a time, and leaves a valid one alone without taking a lock; an INVALID leftover is dropped and built again. PGLite
// builds them inline. The last one reads every stored version once, so it comes last. schema.sql leaves them out: it
// replays on every boot, where a plain CREATE INDEX would block writes.
export const FENCED_VERSION_INDEX = { name: 'page_versions_facts_fence', table: 'page_versions',
  sql: `CREATE INDEX IF NOT EXISTS page_versions_facts_fence
  ON page_versions(page_id,id) WHERE compiled_truth IS NOT NULL AND (strpos(compiled_truth,'gbrain:facts:')>0 OR strpos(COALESCE(timeline,''),'gbrain:facts:')>0)` } as const;

export const QUIET_READ_INDEXES = [PERSISTENCE_REMEMBERED_FACT_INDEX, PERSISTENCE_REFUSED_INDEX, FENCED_VERSION_INDEX] as const;

export const v367: Migration = {
  version: 367,
  name: 'quiet_read_indexes',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 367, QUIET_READ_INDEXES),
};
