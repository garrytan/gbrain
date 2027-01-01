import type { Migration } from './types.ts';
import { addColumnsInShortWaits } from './helpers.ts';

// Which key a call used: access_tokens.id, never the key or a part of it. Two keys can have one name, and token_name holds
// the name. NULL for a registered client, whose token_name is its client ID, and for rows from before, which can't be told
// apart. No index: the owner's reads go by token_name first.
export const v370: Migration = {
  version: 370,
  name: 'mcp_request_log_token_id',
  idempotent: true,
  transaction: false,
  sql: '',
  handler: engine => addColumnsInShortWaits(engine, 370, 'mcp_request_log', { token_id: 'TEXT' }),
};
