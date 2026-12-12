import type { OptionRefusal } from './rust-cli-parity-compare.ts';

const CODE = 'engine_capability_missing' as const;
const LIST_COLUMNS = { member: 'listPages', option: 'listColumnsOnly', code: CODE,
  reason: 'The CLI list asks the page list for rows without body and timeline text. The store does not blank them, so it refuses rather than return a longer row than PGLite does.' } as const;
const TEMPORAL = (member: string, what: string) => ({ member, option: 'temporal', code: CODE,
  reason: `The CLI passes the per-link validity policy (\`temporal\`) to ${member}, ${what}. The store does not take that option, so it refuses rather than ignore the policy.` } as const);
const HELD_PAGES = { member: 'countEmbeddingHeldPages', option: '(none: the member itself)', code: CODE,
  reason: 'Keyword search counts the pages whose embedding is held back, through a SQL-only helper that is not a Rust store member and is not on the documented unsupported list. The refusal names the raw_sql capability. No option of the command changes it.' } as const;

/**
 * Every CLI command whose Rust run ends on a typed refusal of a member the engine otherwise serves (or of a helper that is
 * not on the documented unsupported list). The check is exact: a refusal that is not listed fails, and so does an entry
 * that no case raises any more. Each refusal is the named `engine_capability_missing`, never a silent empty result.
 * Serving these options is engine work, not part of this list.
 */
export const OPTION_REFUSALS: readonly OptionRefusal[] = [
  { command: 'list --json', ...LIST_COLUMNS },
  { command: 'list --type person --json', ...LIST_COLUMNS },
  { command: 'list --tag search --json', ...LIST_COLUMNS },
  { command: 'search keyword --match keyword --json', ...HELD_PAGES },
  { command: 'search "graph memory" --match keyword --json', ...HELD_PAGES },
  { command: 'query "keyword ranking" --no-expand --json', ...HELD_PAGES },
  { command: 'links people/alice-example --json', ...TEMPORAL('getLinks', 'which filters outgoing links') },
  { command: 'backlinks companies/acme-example --json', ...TEMPORAL('getBacklinks', 'which filters incoming links') },
  { command: 'graph people/alice-example --depth 2 --json', ...TEMPORAL('traverseGraph', 'which filters each hop of the walk') },
];
