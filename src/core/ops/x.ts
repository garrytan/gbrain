/** `x_search` (CLI `gbrain x-search`): public posts at X, asked live with the owner's key. Nothing it reads is saved. See src/core/x/search.ts. */
import { X_SEARCH_LIMIT, X_SEARCH_MAX, searchX } from '../x/search.ts';
import type { Operation } from './contract.ts';

const x_search: Operation = {
  name: 'x_search',
  mutating: false,
  idempotent: true,
  outputRedaction: 'retrieval',
  description:
    'Search public posts on X (Twitter) live, newest first. Use it for what people say there now; posts already collected are found with query. '
    + 'Each call costs the brain\'s owner money at X (about $0.005 a post and $0.01 an author), and saves nothing. The answer says what was spent this month.',
  params: {
    query: { type: 'string', required: true, description: 'Words, or X operators: from:alice_example, to:, "exact words", -is:retweet, lang:en, OR.' },
    limit: { type: 'number', description: `Most posts, 10 to ${X_SEARCH_MAX} (default ${X_SEARCH_LIMIT}).` },
    since: { type: 'string', description: 'From this day or time (UTC). Older than 7 days needs archive access at X.' },
    until: { type: 'string', description: 'Up to this day, or before this time (UTC).' },
    cursor: { type: 'string', description: 'next_cursor of the last answer, with the same query.' },
  },
  // It changes nothing, but it spends the owner's money: a connection that may only read doesn't.
  scope: 'write',
  publishGateKey: 'mcp.publish_x',
  cliHints: { name: 'x-search', positional: ['query'] },
  handler: (_ctx, p) => searchX(p),
};

export const xOperations: Operation[] = [x_search];
