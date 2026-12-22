/** #12976: what a machine whose ownership was retired is told (owner-retirement.ts), at connect, at a claim and when it submits a write. */
import { opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { databaseRefusal } from './publication-failure.ts';

export const OWNER_RETIRED = 'owner_retired';
export const RETIRE_ARGV = ['gbrain', 'sources', 'writer', 'deactivate', '--retire-lost-owner'];
const WAY_BACK = 'on the machine that owns a source now, gbrain sources writer transfer prepare <source>; then here, the gbrain sources writer transfer accept command it prints';

export function ownerRetired(shared: boolean) {
  return shared
    ? opError(OWNER_RETIRED, 'This machine was retired as an owner of this brain, so the database takes no write from it. Nothing was written.',
      `Reads still work. The current owner lets it back in with a writer transfer: ${WAY_BACK}. Ask the user first; until then, write from another machine.`,
      { docs: 'docs/guides/troubleshooting.md#owner-retired', fix: readFix('Shows which machine owns each source now, read-only.', { argv: ['gbrain', 'sources', 'writer', 'status', '--json'] }) })
    : opError(OWNER_RETIRED, 'This machine no longer owns this brain: its ownership was retired when the brain moved to another machine.',
      `Use the brain on the machine it moved to. If the user moved it back here on purpose and the other machine is stopped, ${RETIRE_ARGV.join(' ')} --dry-run previews taking it back.`,
      { docs: 'docs/guides/troubleshooting.md#owner-retired', fix: readFix('Previews taking the brain back on this machine; changes nothing.', { argv: [...RETIRE_ARGV, '--dry-run', '--json'] }) });
}

/** The journal's INSERT, with the v360 trigger's refusal of a retired machine's submission as the error above. */
export async function refuseRetiredSubmission<T>(insert: Promise<T>): Promise<T> {
  try { return await insert; } catch (error) {
    if (databaseRefusal(error)?.code === OWNER_RETIRED) throw ownerRetired(true);
    throw error;
  }
}
