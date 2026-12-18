import type { Migration } from './types.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// Each deleted pages row runs one referential check per foreign key that points
// at it, and these seven referencing columns had no index the check can use
// (link_transitions has to_page_id only as a later column), so every check
// scanned the child table: `pages purge-deleted` and `sources remove` then cost
// (pages deleted) x (child rows). Nullable columns get a partial index: the
// check's `col = $1` is strict. Postgres builds each CONCURRENTLY outside a
// transaction, PGLite inline. DDL only. schema.sql and the TS fragments leave
// them out, as with v353: they replay on boot, where a plain CREATE INDEX would
// block writes to link_transitions for the length of the build.
const INDEXES = [
  { name: 'link_transitions_to_page_idx', table: 'link_transitions',
    sql: 'CREATE INDEX IF NOT EXISTS link_transitions_to_page_idx ON link_transitions (to_page_id)' },
  { name: 'link_edge_proposals_a_to_page_idx', table: 'link_edge_proposals',
    sql: 'CREATE INDEX IF NOT EXISTS link_edge_proposals_a_to_page_idx ON link_edge_proposals (a_to_page_id)' },
  { name: 'link_edge_proposals_b_to_page_idx', table: 'link_edge_proposals',
    sql: 'CREATE INDEX IF NOT EXISTS link_edge_proposals_b_to_page_idx ON link_edge_proposals (b_to_page_id)' },
  { name: 'link_edge_proposals_ending_to_page_idx', table: 'link_edge_proposals',
    sql: 'CREATE INDEX IF NOT EXISTS link_edge_proposals_ending_to_page_idx ON link_edge_proposals (ending_to_page_id) WHERE ending_to_page_id IS NOT NULL' },
  { name: 'entity_identities_page_id_idx', table: 'entity_identities',
    sql: 'CREATE INDEX IF NOT EXISTS entity_identities_page_id_idx ON entity_identities (page_id)' },
  { name: 'page_body_stagings_page_id_idx', table: 'page_body_stagings',
    sql: 'CREATE INDEX IF NOT EXISTS page_body_stagings_page_id_idx ON page_body_stagings (page_id) WHERE page_id IS NOT NULL' },
  { name: 'secret_store_occurrence_page_id_idx', table: 'secret_store_occurrence',
    sql: 'CREATE INDEX IF NOT EXISTS secret_store_occurrence_page_id_idx ON secret_store_occurrence (page_id) WHERE page_id IS NOT NULL' },
] as const;

export const v355: Migration = {
  version: 355,
  name: 'pages_foreign_key_indexes',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 355, INDEXES),
};
