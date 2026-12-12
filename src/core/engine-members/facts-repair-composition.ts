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
import type { Part883Members } from './part8-83.ts';
import type { Part56Carried83Members } from './part56-carried-83.ts';
import type { Part887Members } from './part8-87.ts';
import type { Part56Carried87Members } from './part56-carried-87.ts';
import type { Part886Members } from './part8-86.ts';
import type { Part885Members } from './part8-85.ts';
import type { Part56Carried85Members } from './part56-carried-85.ts';
import type { Part885bMembers } from './part8-85b.ts';
import type { Part885cMembers } from './part8-85c.ts';
import type { Part56Carried85bMembers } from './part56-carried-85b.ts';

export interface FactsRepairMembers extends FactsStatementMembers, Part7FactsMembers, RepairTrack2Members,
  Part7b71aMembers, Part7b71bMembers, Part7b72Members, Part7b7375Members, Part7b74Members, Part7b76Members,
  Part883Members,
  Part56Carried83Members,
  Part887Members,
  Part56Carried87Members,
  Part886Members,
  Part885Members,
  Part56Carried85Members,
  Part56Carried85bMembers,
  Part885bMembers,
  Part885cMembers {}
