import type { UnsupportedRefusal } from './rust-cli-parity-compare.ts';

const RAW = (what: string) => ({ member: 'executeRaw', reason: `${what} runs raw SQL through executeRaw, which the Rust engine does not serve (it refuses with the raw_sql capability), so the command ends on the typed refusal.` } as const);

/**
 * Every setup write and CLI command whose Rust run ends on a typed refusal of a member the engine does not serve. A
 * member that is unsupported everywhere refuses wherever a command reaches it, so listing the member alone would let any
 * command lose Rust support without a failure. The check is exact, like the option-refusal list
 * (test/rust-cli-parity-option-refusals.ts): a refusal of an unsupported member that is not listed for its command fails
 * the parity test, and so does an entry that no run raises any more. Serving these members is engine work, not part of
 * this list.
 */
export const UNSUPPORTED_REFUSALS: readonly UnsupportedRefusal[] = [
  { command: 'import <fixture> --no-embed --json', member: 'replaceDerivedAliases',
    reason: 'The import writes derived aliases through replaceDerivedAliases, which the Rust engine does not serve, so the setup write ends on the typed refusal.' },
  { command: 'extract all --source db --json', ...RAW('The extract setup write') },
  { command: 'search-exact "graph memory" --json', ...RAW('Exact search') },
  { command: 'wanted --json', ...RAW('The wanted report') },
  { command: 'whois alice --json', ...RAW('The whois lookup') },
  { command: 'orphans --json', ...RAW('The orphan report') },
  { command: 'rank-entities --json', ...RAW('Entity ranking') },
  { command: 'entity "Alice Example" --json', ...RAW('The entity view') },
  { command: 'recall people/alice-example --json', ...RAW('Recall') },
  { command: 'sources list --json', ...RAW('The source list') },
  { command: 'extraction-pending --json', ...RAW('The pending-extraction report') },
];
