/** The part 7b members (engine-members/part7b-*.ts). Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const PART7B_MEMBERS = {
  // part7b-71a
  // part7b-71b
  // part7b-72
  // part7b-7375
  // part7b-74
  // part7b-74-a1
  // part7b-74-a2
  // part7b-74-b
  // part7b-74-c1
  readGenerationItemsByIds: 'persistence_journal',
  listUnmatchedGenerationRows: 'persistence_journal',
  listRestorableGenerationRows: 'persistence_journal',
  readHeldGenerationProposal: 'persistence_journal',
  readOldestSyncHoldAt: 'persistence_journal',
  readLastFinishedJobAt: 'minion_queue',
  // part7b-74-c2
  // part7b-76
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
