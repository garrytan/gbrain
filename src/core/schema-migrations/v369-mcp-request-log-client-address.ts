import type { Migration } from './types.ts';
import { addColumnsInShortWaits } from './helpers.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// Where an HTTP call came from and what the client calls itself (src/core/request-caller.ts), for the owner's view of
// who uses a key. Nullable and without a default, so no row is read or rewritten; rows from before stay NULL and read as
// `not_recorded`. No index: the owner's two reads go by token_name, and with one million rows they are quick without one.
// Every call writes to this table, so it waits for its lock in short turns: a running backup no longer stops all agents.
export const v369: Migration = {
  version: 369,
  name: 'mcp_request_log_client_address',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => addColumnsInShortWaits(engine, 369, 'mcp_request_log', { client_address: 'TEXT', client_address_kind: 'TEXT', client_app: 'TEXT' }),
};
