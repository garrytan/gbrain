/**
 * The synthetic team (three-features plan, PR 1): two invented teams sharing one brain, with deadlines, a SaaS renewal
 * and an invoice each, written through household_add, and the at_risk answer a person computed by hand for AS_OF. No
 * real team or company: every name is invented. It is also the practice brain for skills that read at_risk.
 */

export const AS_OF = '2026-12-01';
export const TIMEZONE = 'America/Los_Angeles';
export const TEAM_A = 'team-a';
export const TEAM_B = 'team-b';
/** The brain's owner (in neither team), a team-A member and a team-B member. */
export const OWNER = 'owner-example';
export const MEMBER_A = 'alice-example';
export const MEMBER_B = 'bob-example';

export type TeamAdd = { team: string; kind: string; title: string } & Record<string, unknown>;

/** The household_add calls, in order. The comments carry the hand computation for AS_OF (window 7, include due). */
export const TEAM_RECORDS: TeamAdd[] = [
  // score = state (overdue 50, at_risk 30, upcoming 10) - min(days_left, 14) + kind weight (bill 6, deadline 5, renewal 5)
  { team: TEAM_A, kind: 'bill', title: 'Acme invoice', due: '2026-11-28', amount: 1200, currency: 'USD' }, // -3 overdue: 50+3+6 = 59
  { team: TEAM_A, kind: 'deadline', title: 'Quarterly report', due: '2026-12-03' }, // 2 at_risk: 30-2+5 = 33
  { team: TEAM_A, kind: 'renewal', title: 'Design tool seats', cancel_by: '2026-12-05', renews_on: '2026-12-06', recurs: 'yearly', amount: 240, currency: 'USD' }, // 4 at_risk: 30-4+5 = 31
  { team: TEAM_A, kind: 'deadline', title: 'Planning doc', due: '2026-12-20' }, // 19: ok
  { team: TEAM_B, kind: 'deadline', title: 'Quarterly report', due: '2026-12-02' }, // same title as team A: its own page
  { team: TEAM_B, kind: 'renewal', title: 'Analytics renewal', cancel_by: '2026-12-04', recurs: 'monthly', amount: 90, currency: 'USD' },
  { team: TEAM_B, kind: 'deadline', title: 'Launch checklist', due: '2026-11-30' },
  { team: TEAM_B, kind: 'bill', title: 'Hosting invoice', due: '2026-12-06', amount: 300, currency: 'USD' },
];

/** Team A's at_risk answer for AS_OF (include due), by title, and its counts. */
export const EXPECTED_TEAM_A = ['Acme invoice', 'Quarterly report', 'Design tool seats'];
export const EXPECTED_TEAM_A_COUNTS = { overdue: 1, at_risk: 2, upcoming: 0, ok: 1, unknown: 0, invalid: 0 };
/** Titles only team B has: none of them may reach a team-A member, in any answer. */
export const TEAM_B_ONLY = ['Analytics renewal', 'Launch checklist', 'Hosting invoice'];

export type Call = (op: string, params: Record<string, unknown>) => Promise<any>;

/** Seeds both teams through `call`; returns slug by "<team>:<title>". */
export async function seedSyntheticTeams(call: Call): Promise<Map<string, string>> {
  const slugs = new Map<string, string>();
  for (const record of TEAM_RECORDS) {
    const out = await call('household_add', record);
    slugs.set(`${record.team}:${record.title}`, out.slug);
  }
  return slugs;
}
