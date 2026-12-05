/** The doctor read members. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const DOCTOR_MEMBERS = {
  listRecordedTombstones: 'health',
  readProjectionBacklog: 'health',
  listDerivedOriginParks: 'persistence_journal',
  listPurgeParks: 'persistence_journal',
  // Doctor terminal reads: the grouped terminal write failure aggregate, its drill-down batch and the open-pass blocker statements doctor ran through executeRaw
  readTerminalFailureGroups: 'persistence_journal',
  listTerminalFailureBatch: 'persistence_journal',
  listOpenPassCheckpointBlockers: 'persistence_journal',
  listWorktreeBlockerRequests: 'persistence_journal',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
