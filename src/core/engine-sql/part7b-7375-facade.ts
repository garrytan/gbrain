/**
 * Part 7b (7.3 purge and 7.5 repair scans): the SQL members installed on both SQL engines (engine-sql/part7b-facades.ts),
 * the four group facades merged into one class. Each member runs the statement its caller ran on master, through the engine's executor.
 */
import { Part7b7375Base } from './part7b-7375-base.ts';
import { Part7b7375PurgeSqlMembers } from './part7b-7375-p-facade.ts';
import { Part7b7375PageScansSqlMembers } from './part7b-7375-s-facade.ts';
import { Part7b7375FenceScansSqlMembers } from './part7b-7375-f-facade.ts';
import { Part7b7375TakesVersionsSqlMembers } from './part7b-7375-t-facade.ts';
import { Part7b7375RepairSqlMembers } from './part7b-7375-r-facade.ts';

export class Part7b7375SqlMembers extends Part7b7375Base {}
export interface Part7b7375SqlMembers extends Part7b7375PurgeSqlMembers, Part7b7375PageScansSqlMembers, Part7b7375FenceScansSqlMembers, Part7b7375TakesVersionsSqlMembers, Part7b7375RepairSqlMembers {}
for (const group of [Part7b7375Base, Part7b7375PurgeSqlMembers, Part7b7375PageScansSqlMembers, Part7b7375FenceScansSqlMembers, Part7b7375TakesVersionsSqlMembers, Part7b7375RepairSqlMembers]) {
  Object.defineProperties(Part7b7375SqlMembers.prototype, Object.fromEntries(Object.entries(Object.getOwnPropertyDescriptors(group.prototype)).filter(([name]) => name !== 'constructor')));
}
