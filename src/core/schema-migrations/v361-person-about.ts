import type { Migration } from './types.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// The person line: what the brain owner wrote about who a member is, and about a
// connection that belongs to nobody (a group chat's shared agent). Reads made for
// that person carry it as text for the model (src/core/access/person-line.ts); no
// access decision reads it. NULL for every existing row, so an upgraded brain
// answers as before until the owner writes a line. Database only, no backfill, and
// like v301 no schema.sql mirror.
export const v361: Migration = {
  version: 361,
  name: 'person_about',
  idempotent: true,
  sql: `
ALTER TABLE access_members ADD COLUMN IF NOT EXISTS about TEXT CHECK (about IS NULL OR char_length(about) BETWEEN 1 AND 200);
ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS about TEXT CHECK (about IS NULL OR char_length(about) BETWEEN 1 AND 200);
ALTER TABLE oauth_clients ADD COLUMN IF NOT EXISTS about TEXT CHECK (about IS NULL OR char_length(about) BETWEEN 1 AND 200);
`,
};
