/**
 * #9906: `gbrain people reject` and `gbrain people hold`, recorded as identity decisions so the existing dedupe store,
 * its store-mismatch refusal and `gbrain dedupe undo <decision>` apply. Each is a one-member "different" decision on the
 * candidate's name-free member `~people/<id>` with group id `people:not_a_page` (reject: the candidate is hidden) or
 * `people:mixed_name` (hold: the name is two people, so it is promoted only by --facts). Neither carries a name, so a
 * decision outlives a purge of its facts as a name-free tombstone.
 *
 * Where it is recorded: a candidate built only from world facts in a source that is not owner-only, on a brain with a
 * home repository, goes to the repository like any dedupe decision (recordDecisions). Anything else is a database row:
 * on a repo-less brain the row is the record, and a candidate with private or owner-only evidence gets
 * `git_export = 'never'`, which `gbrain dedupe` reconcile and a repository attach honour (identity-decisions.ts
 * unpublishableMembers), so it is never committed (F1). A database-only verdict for a candidate whose earlier verdict is
 * committed refuses (`people_verdict_refused`): the committed one would win at the next projection.
 */
import type { OperationContext } from '../ops/contract.ts';
import { opError } from '../ops/contract.ts';
import { decisionId, identityHome, recordDecisions, storeMismatch, type DecisionInput } from '../entities/identity-decisions.ts';
import { isOwnerOnlySourceConfig } from '../access/owner-only.ts';
import { candidateMember, findCandidate, PEOPLE_DECISION } from './candidates.ts';
import { assertPeopleOwner, PEOPLE_DOCS } from './access.ts';

export type PeopleVerdict = keyof typeof PEOPLE_DECISION;
export interface VerdictReport { decision_id: string; candidate_id: string; source_id: string; verdict: PeopleVerdict; store: 'git' | 'database'; git_export: 'never' | null }

export async function recordPeopleVerdict(ctx: OperationContext, sourceId: string, ref: string, verdict: PeopleVerdict): Promise<VerdictReport> {
  assertPeopleOwner(ctx);
  const { engine } = ctx;
  const c = await findCandidate(engine, sourceId, ref);
  if (!c) {
    throw opError('people_candidate_not_found', `No live chat fact in source ${sourceId} names candidate ${ref}, so nothing was recorded.`,
      `List candidates with gbrain people candidates --source ${sourceId}.`, { docs: `${PEOPLE_DOCS}#reject-and-hold` });
  }
  const member = candidateMember(sourceId, c.candidate_id);
  const decision: DecisionInput = { verdict: 'different', members: [member], group_id: PEOPLE_DECISION[verdict], entity_id: null, canonical: null, decided_by: 'owner' };
  const source = (await engine.listAllSources({ includeArchived: true })).find(s => s.id === sourceId);
  const privateEvidence = c.facts.some(f => f.visibility === 'private') || !source || isOwnerOnlySourceConfig(source.config);
  const home = await identityHome(engine);
  const id = decisionId([member]);
  const report = { decision_id: id, candidate_id: c.candidate_id, source_id: sourceId, verdict };
  if (home && !privateEvidence) {
    await recordDecisions(engine, [decision], `gbrain people ${verdict === 'not_a_page' ? 'reject' : 'hold'} ${c.candidate_id}`);
    return { ...report, store: 'git', git_export: null };
  }
  const read = await engine.listIdentityDecisions();
  if (!home && read.decisions.some(d => d.origin === 'git')) throw storeMismatch(read.decisions);
  if (read.decisions.some(d => d.decision_id === id && d.origin === 'git')) {
    throw opError('people_verdict_refused', `Candidate ${c.candidate_id} already has a verdict committed to the repository (decision ${id}), and this one must stay out of git, so the committed one would win; nothing was recorded.`,
      `Undo the committed verdict with gbrain dedupe undo ${id}, then run the command again.`, { reason: 'git_verdict_exists', docs: `${PEOPLE_DOCS}#reject-and-hold` });
  }
  const gitExport = privateEvidence ? 'never' as const : null;
  await engine.applyIdentityDecisions({ upsert: [{ ...decision, decision_id: id, decided_at: new Date().toISOString(), origin: 'database', home_source_id: null,
    git_blob: null, evidence: null, git_export: gitExport }] });
  return { ...report, store: 'database', git_export: gitExport };
}
