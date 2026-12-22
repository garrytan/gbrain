import type { Migration } from './types.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// Conversation facts publication clock (src/core/facts/conversation-publication.ts). One row per conversation page, holding
// a counter that every committed conversation facts publication of the page advances in its own transaction, whether or not
// it changed a fact row (a claim narrowed to private with no active copy, a claim skipped as a duplicate or under a purge
// tombstone). A frozen entry's generation names the counter it was read at, so an older entry is stale once any later
// publication of its page committed. Page ids are never reused, and the row goes with its page. No text: ids and a count.
// Mirrored in src/schema.sql.
export const v351: Migration = {
  version: 351,
  name: 'conversation_publication_clock',
  idempotent: true,
  sql: `
CREATE TABLE IF NOT EXISTS conversation_publication_clock (
  page_id INTEGER PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  seq     BIGINT  NOT NULL CHECK (seq > 0)
);
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles r WHERE pg_has_role(current_user, r.oid, 'USAGE') AND (r.rolbypassrls OR r.rolsuper)) THEN
    ALTER TABLE conversation_publication_clock ENABLE ROW LEVEL SECURITY;
  END IF;
END $rls$;
`,
};
