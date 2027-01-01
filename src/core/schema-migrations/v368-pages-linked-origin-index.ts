import type { Migration } from './types.ts';
import { LINKED_ORIGIN_INDEX } from '../search/declared-origins.ts';
import { buildIndexesOnlineOrStop } from './helpers.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// A page's `derived_from` can name a page with a link, which can be written in many ways, so idx_pages_frontmatter can't
// find the pages that name a given one. Before a private page is purged, every page with such a link is read
// (repair/private-labels.ts, namingSql); this index holds only those. That read gives the same answer without it, only
// slower. Postgres builds it CONCURRENTLY outside a transaction and leaves a valid one alone; an INVALID leftover is
// dropped and built again. PGLite builds it inline. schema.sql leaves it out: it replays on every boot, where a plain
// CREATE INDEX would block writes.
export const v368: Migration = {
  version: 368,
  name: 'pages_linked_origin_index',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => buildIndexesOnlineOrStop(engine, 368, [LINKED_ORIGIN_INDEX]),
};
