/**
 * Team records (three-features plan, PR 1): a household-shaped record (`type: household`) whose audience is one team,
 * an existing access group, written `audience: team` with `team: <group id>`. Its page lives under
 * team/<group>/due/<kind>/<slug>, so two teams with the same title never collide, and its readers are the owner and
 * group:<team>. A team record needs a brain that serves several people and a group that exists; a remote writer other
 * than the owner must be in the group. Everything here reads the database, so a repo-less brain behaves the same.
 */
import type { BrainEngine } from '../engine.ts';
import type { Action } from '../agent-output.ts';
import { brainServes } from '../access/serves.ts';
import { listGroups } from '../access/members.ts';
import { opError } from '../ops/contract.ts';
import { callerIdentities } from '../search/private-visibility.ts';
import { TEAM_ID_RE } from './record.ts';

const DIAGNOSE: Action = { argv: ['gbrain', 'access', 'serves'], consent: [], actor: 'agent', requires_exclusive: false,
  why: 'Shows whether this brain serves one person or several, what decided it, and its members; changes nothing.' };
const GROUP_LIST: Action = { argv: ['gbrain', 'access', 'group', 'list', '--json'], consent: [], actor: 'host_admin', requires_exclusive: false, why: 'Lists the access groups on this brain; changes nothing.' };

/**
 * The refusal for a team write on a brain that serves one person, branched on why it does (R2-L). An explicit
 * `access.serves one` is not changed by adding a member, so that branch names the owner's `gbrain access serves
 * several`; an unset setting with fewer than two enabled members names adding a member. Both lead with the read-only
 * diagnosis (`gbrain access serves`) and name the brain's owner, on the brain host, as the one who acts.
 */
export function teamNeedsMembersError(team: string, serves: { from: 'config' | 'members'; enabled_members: string[] }) {
  if (serves.from === 'config') {
    return opError('household_team_needs_members', `Team records need a brain that serves several people, and this brain is set to serve one person (access.serves one), so nothing was written for team ${team}.`,
      `Ask the brain's owner to set the brain to serve several people on the brain host (gbrain access serves several --members, naming each person; adding a member does not change an explicit access.serves one), then to add the team's people to group ${team}.`,
      { reason: 'serves_one_explicit', fix: { ...DIAGNOSE, then: { argv: ['gbrain', 'access', 'serves', 'several', '--members', '<ids>'], inputs: [{ name: 'ids', how: 'The member ids of the people this brain serves, comma-separated.' }],
        consent: [], actor: 'host_admin', requires_exclusive: false, why: 'The brain owner sets the brain to serve several people; it previews first and --yes applies.' } } });
  }
  return opError('household_team_needs_members', `Team records need a brain that serves several people, and this brain has ${serves.enabled_members.length} enabled member(s), so nothing was written for team ${team}.`,
    `Ask the brain's owner to add the team's people as members in group ${team} on the brain host (gbrain access member add, with --groups ${team}); the brain serves several people once two members are enabled.`,
    { reason: 'too_few_members', fix: { ...DIAGNOSE, then: { argv: ['gbrain', 'access', 'member', 'add', '<id>', '--groups', team], inputs: [{ name: 'id', how: 'A member id for a person on the team, e.g. alice-example.' }],
      consent: [], actor: 'host_admin', requires_exclusive: false, why: 'The brain owner adds a member in the team group.' } } });
}

/**
 * The team id a record names, once the brain serves several people and the group exists; refuses
 * household_team_needs_members or household_team_unknown otherwise. Writes nothing.
 */
export async function assertTeamPlacement(engine: Pick<BrainEngine, 'executeRaw' | 'getConfig' | 'listActiveAccessMembers'>, raw: unknown): Promise<string> {
  const team = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!TEAM_ID_RE.test(team)) {
    throw opError('household_team_unknown', 'A team record needs team: <group id> naming an access group, and it names none, so nothing was written.',
      'Set team to an access group id from gbrain access group list.', { fix: GROUP_LIST });
  }
  const serves = await brainServes(engine);
  if (serves.serves !== 'several') throw teamNeedsMembersError(team, serves);
  const [group] = await listGroups(engine as BrainEngine, team);
  if (!group) {
    throw opError('household_team_unknown', `No access group named ${team} exists on this brain, so nothing was written.`,
      `Name an existing group, or ask the brain's owner to create it on the brain host (gbrain access group add ${team} --members, naming each person).`, { fix: GROUP_LIST });
  }
  return team;
}

/** Refuses household_team_not_member unless every identity of the current caller is in group `team`. */
export function assertCallerInTeam(team: string): void {
  if (callerIdentities().every(identity => identity.includes(`group:${team}`))) return;
  throw opError('household_team_not_member', `Only members of team ${team} and the brain's owner can write its records, and this connection is not in group ${team}, so nothing was written.`,
    `Ask the brain's owner to add you to the team on the brain host (gbrain access group add ${team} --members, with your member id), or write a home record instead.`,
    { fix: { argv: ['gbrain', 'whoami', '--json'], mcp: { tool: 'whoami', arguments: {} }, consent: [], actor: 'agent', requires_exclusive: false, why: 'Shows the member and groups this connection acts as; changes nothing.' } });
}
