/** Compose existing facts and the bounded caller-conversion contracts at the engine boundary. */
import type { FactsStatementMembers } from './facts-statements.ts';
import type { Part7FactsMembers } from './part7-facts.ts';
import type { RepairTrack2Members } from './track2-repair.ts';
import type { Part7b71aMembers } from './part7b-71a.ts';
import type { Part7b71bMembers } from './part7b-71b.ts';
import type { Part7b72Members } from './part7b-72.ts';
import type { Part7b7375Members } from './part7b-7375.ts';
import type { Part7b74Members } from './part7b-74.ts';
import type { Part7b76Members } from './part7b-76.ts';
import type { Part886Members } from './part8-86.ts';

export interface FactsRepairMembers extends FactsStatementMembers, Part7FactsMembers, RepairTrack2Members,
  Part7b71aMembers, Part7b71bMembers, Part7b72Members, Part7b7375Members, Part7b74Members, Part7b76Members, Part886Members {}
