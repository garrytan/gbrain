/**
 * The held-concept rebuild's members (BrainEngine readHeldConcept, isConceptStillHeld, lockHeldConcept,
 * lockLiveConceptMembers, listLiveConceptMemberRevisions, listConceptIncomingLinks, carryConceptIncomingLinks,
 * readTombstoneWindow, readConceptStatedKinds, readRebuildAccess, readHeldConceptRows): SQL in
 * engine-sql/concept-rebuild.ts on the SQL engines, served from rust/crates/gbrain-store/src/concept_rebuild.rs here.
 *
 * The held predicate's owed-purge op is passed from OWED_PURGE_OP, so the store and the SQL read the same checkpoint
 * op. The access read's page policy is read off the same module-load texts ACCESS_SQL splices (ACCESS_OPEN_SQL), and
 * the held-concept report's off the texts it renders at call time, so the store judges the page as the SQL does. What
 * each member answers and where it differs: rust/docs/store/concept_rebuild.md.
 */
import { OWED_PURGE_OP } from '../../persistence/derived-origin-hold.ts';
import type { HeldConceptRow } from '../../engine-sql/concept-rebuild.ts';
import { privacyAliasSql, privacyPartSql, privatePagesFilterFragment } from '../../search/private-visibility.ts';
import { storeCall, type StoreMember } from './common.ts';
import { pagePolicyFlags } from './private-provenance.ts';

export const readHeldConcept: StoreMember<[pageId: number], { deleted_us: string } | null> = async (brain, pageId) =>
  (await storeCall({ member: 'readHeldConcept' }, () => brain.readHeldConcept(pageId, OWED_PURGE_OP)) as { deleted_us: string } | null) ?? null;

export const readHeldConceptRows: StoreMember<[], HeldConceptRow[]> = async (brain) => {
  const privateAliases = privacyPartSql('p').includes(privacyAliasSql('p'));
  const rows = await storeCall({ member: 'readHeldConceptRows' }, () =>
    brain.readHeldConceptRows(OWED_PURGE_OP, privateAliases, pagePolicyFlags(privatePagesFilterFragment('p')))) as HeldConceptRow[];
  return rows.map(r => ({ ...r, id: Number(r.id) }));
};
