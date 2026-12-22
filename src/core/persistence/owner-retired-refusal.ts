/** #12976: what a machine whose ownership was retired is told (owner-retirement.ts), when it opens the brain or claims a source. */
import { opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';

export const OWNER_RETIRED = 'owner_retired';
const RETIRE_ARGV = ['gbrain', 'sources', 'writer', 'deactivate', '--retire-lost-owner'];

export const ownerRetired = () => opError(OWNER_RETIRED, 'This machine no longer owns this brain: its ownership was retired when the brain moved to another machine.',
  `Use the brain on the machine it moved to. If the user moved it back here on purpose and the other machine is stopped, ${RETIRE_ARGV.join(' ')} --dry-run previews taking it back.`,
  { docs: 'docs/guides/troubleshooting.md#owner-retired', fix: readFix('Previews taking the brain back on this machine; changes nothing.', { argv: [...RETIRE_ARGV, '--dry-run', '--json'] }) });
