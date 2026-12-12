/** The part 7b members (engine-members/part7b-*.ts). Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const PART7B_MEMBERS = {
  // part7b-71a
  // part7b-71b
  listOversizedStaleFacts: 'implemented',
  lockFactEmbeddingConfig: 'implemented',
  listExistingPageFacts: 'implemented',
  listPageDateFields: 'implemented',
  listSlugHolderSourceIds: 'implemented',
  listAdmittedPageDateFields: 'implemented',
  listReadableEntityPages: 'implemented',
  countClaimConflictPairs: 'implemented',
  countLegacyFactsPending: 'implemented',
  findBulkFactDays: 'implemented',
  listAllUnarchivedSourceIds: 'implemented',
  listClaimConflictPairs: 'implemented',
  listContestedProposalPairs: 'implemented',
  listDeletedPageSlugsWithActiveFacts: 'implemented',
  listExpirableFactIdsOfDeletedPage: 'implemented',
  listFactHoldingRefs: 'implemented',
  listFactSourcePages: 'implemented',
  listFactsReconcileBacklog: 'implemented',
  listFenceRowGroups: 'implemented',
  listFenceRowSupersession: 'implemented',
  listFencedFactsOfMissingPages: 'implemented',
  listFreshExtractionOutcomes: 'implemented',
  listHeldFactRows: 'implemented',
  listHeldMoveRows: 'implemented',
  listHeldWideningFactIds: 'implemented',
  listOntologyObservationSlugs: 'implemented',
  listReadablePageSlugs: 'implemented',
  listStruckHeldRows: 'implemented',
  listTypedClaimFactsAtPages: 'implemented',
  listUnarchivedSourceRows: 'implemented',
  readDeletedPageBody: 'implemented',
  readFactWrittenDates: 'implemented',
  readFenceRowNumHint: 'implemented',
  readFenceRowOccupant: 'implemented',
  readHeldAccessState: 'implemented',
  readHeldConfigValue: 'implemented',
  readHeldPageLocation: 'implemented',
  readHeldRowVisibility: 'implemented',
  readHeldVersionsEdited: 'implemented',
  readLiveFactEntityPage: 'implemented',
  // part7b-72
  // part7b-7375
  // part7b-74
  // part7b-76
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
