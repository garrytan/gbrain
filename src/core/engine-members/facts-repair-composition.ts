/** Compose existing facts and the bounded caller-conversion contracts at the engine boundary. */
import type { FactsStatementMembers } from './facts-statements.ts';
import type { Part7FactsMembers } from './part7-facts.ts';
import type { RepairTrack2Members } from './track2-repair.ts';

export interface FactsRepairMembers extends FactsStatementMembers, Part7FactsMembers, RepairTrack2Members {}
