/** The doctor read members. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const DOCTOR_MEMBERS = {
  readPeoplePromotionReceipt: 'persistence_journal',
  listPendingPeoplePromotions: 'persistence_journal',
  insertPeoplePromotionReceipt: 'persistence_journal',
  patchPeoplePromotionReceipt: 'persistence_journal',
  acquirePeoplePromotionLease: 'persistence_journal',
  releasePeoplePromotionLease: 'persistence_journal',

  listAccessGroupMemberships: 'access_control',
  listAccessMemberStatuses: 'access_control',
  readFeedbackStatus: 'health',
  readExtractKindRollup7d: 'health',
  countAtomExtractionBacklog: 'health',
  listAccessMemberRows: 'access_control',
  isAccessStateUnreadable: 'access_control',
  readSyncAdmissionSettingRow: 'config',
  listSourceCheckpointRecords: 'persistence_journal',
  insertOpCheckpointIfAbsent: 'persistence_journal',
  upsertFenceTrendRunRecord: 'persistence_journal',


  // doctor checkpoint reads (engine-sql/doctor-checkpoints.ts)
  listFenceCandidateRecords: 'persistence_journal',
  listDerivedOriginParks: 'persistence_journal',
  listManagedSyncBacklogHeaders: 'persistence_journal',
  listFenceCensusSources: 'sources',
  readFencePassHorizon: 'health',
  listFenceCensusPagesById: 'pages',
  listFenceCensusPagesUpdated: 'pages',
  listLiveFencePageIds: 'pages',
  readFenceScanRecord: 'persistence_journal',
  writeFenceScanRecord: 'persistence_journal',
  upsertFenceCandidatePart: 'persistence_journal',
  clearFenceCandidateParts: 'persistence_journal',
  readFenceTrendRecords: 'persistence_journal',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
