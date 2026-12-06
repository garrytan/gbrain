/** The doctor read members. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const DOCTOR_MEMBERS = {

  // doctor checkpoint reads (engine-sql/doctor-checkpoints.ts)
  listFenceCandidateRecords: 'persistence_journal',
  listDerivedOriginParks: 'persistence_journal',
  readSyncAdmissionSettingRow: 'config',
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
