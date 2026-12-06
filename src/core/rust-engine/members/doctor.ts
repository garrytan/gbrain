/** The doctor read members. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const DOCTOR_MEMBERS = {

  // doctor reads, second set (engine-sql/doctor-acc.ts; rust/docs/store/cli-reads-doctor-acc.md)
  isAccessStateUnreadable: 'access_control',
  listAccessMemberRows: 'access_control',
  listDerivedOriginParks: 'persistence_journal',
  readSyncAdmissionSettingRow: 'config',
  listFenceCensusSources: 'sources',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
