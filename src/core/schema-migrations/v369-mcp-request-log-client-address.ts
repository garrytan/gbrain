import type { Migration } from './types.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// Where an HTTP call came from and what the client calls itself (src/core/request-caller.ts), for the owner's view of
// who uses a key. Nullable and without a default, so no row is read or rewritten; rows from before stay NULL and read as
// `not_recorded`. No index: the owner's two reads go by token_name, and with one million rows they are quick without one.
export const v369: Migration = {
  version: 369,
  name: 'mcp_request_log_client_address',
  idempotent: true,
  sql: `
    ALTER TABLE mcp_request_log
      ADD COLUMN IF NOT EXISTS client_address      TEXT,
      ADD COLUMN IF NOT EXISTS client_address_kind TEXT,
      ADD COLUMN IF NOT EXISTS client_app          TEXT;
  `,
};
