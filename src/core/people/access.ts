/**
 * #9906: who may run `gbrain people`: the brain owner at the trusted local CLI, never an enforced member, a remote or
 * subagent caller, or an --as preview. Candidates and verdicts name the people in private chat facts, so every
 * subcommand checks this in code before anything is read (the CLI command table also refuses thin clients and the
 * enforced-member allow-list refuses the command; this is the check the core relies on).
 */
import { enforcedModeOn } from '../../cli/enforced-member.ts';
import { opError, type OperationError } from '../ops/contract.ts';

export const PEOPLE_DOCS = 'docs/guides/people-from-chats.md';

export interface PeopleCaller { remote: boolean; viaSubagent?: boolean; applyRemoteReadPolicy?: boolean; accessIdentity?: readonly unknown[] }

export function peopleOwnerOnly(): OperationError {
  return opError('people_owner_only', 'Only the brain owner at the trusted local CLI can list, promote, reject, hold or undo people candidates; nothing was read or written.',
    'Run gbrain people on the brain host as its owner, outside an enforced-member launcher and without --as.', { docs: `${PEOPLE_DOCS}#who-can-run-it` });
}

export function assertPeopleOwner(caller: PeopleCaller, env: NodeJS.ProcessEnv = process.env): void {
  if (enforcedModeOn(env) || caller.remote !== false || caller.viaSubagent || caller.applyRemoteReadPolicy || caller.accessIdentity?.length) throw peopleOwnerOnly();
}
