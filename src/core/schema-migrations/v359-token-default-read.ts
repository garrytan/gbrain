import type { Migration } from './types.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// The per-token default read scope (grants/model.ts DefaultReadGrant).
// `write_source` makes a read that names no source stay in the token's write
// source; `granted_sources` (the default every existing row reads) keeps it
// spanning the whole grant. A constant default, so no row is rewritten. Not
// mirrored into access_tokens.permissions: an older binary reads the whole
// grant, as it always did. No schema.sql mirror, like private_pages (v280).
// Provisional number: confirmed at landing.
export const v359: Migration = {
  version: 359,
  name: 'token_default_read',
  idempotent: true,
  sql: `
ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS default_read TEXT NOT NULL DEFAULT 'granted_sources'
  CHECK (default_read IN ('granted_sources', 'write_source'));
`,
};
