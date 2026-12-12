/** Part 7b (7.3 purge and 7.5 repair scans): the BrainEngine members this area adds, one contract file per group. */
import type { Part7b7375PurgeMembers } from './part7b-7375-p.ts';
import type { Part7b7375PageScansMembers } from './part7b-7375-s.ts';
import type { Part7b7375FenceScansMembers } from './part7b-7375-f.ts';
import type { Part7b7375TakesVersionsMembers } from './part7b-7375-t.ts';
import type { Part7b7375RepairMembers } from './part7b-7375-r.ts';

export interface Part7b7375Members extends Part7b7375PurgeMembers, Part7b7375PageScansMembers, Part7b7375FenceScansMembers, Part7b7375TakesVersionsMembers, Part7b7375RepairMembers {}
