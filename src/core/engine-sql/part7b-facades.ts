/** The part 7b SQL facades, installed on both SQL engines next to the part 7a ones. */
import { Part7b71aSqlMembers } from './part7b-71a-facade.ts';
import { Part7b71bSqlMembers } from './part7b-71b-facade.ts';
import { Part7b72SqlMembers } from './part7b-72-facade.ts';
import { Part7b7375SqlMembers } from './part7b-7375-facade.ts';
import { Part7b74SqlMembers } from './part7b-74-facade.ts';
import { Part7b76SqlMembers } from './part7b-76-facade.ts';

export const PART7B_SQL_FACADES = [Part7b71aSqlMembers, Part7b71bSqlMembers, Part7b72SqlMembers, Part7b7375SqlMembers, Part7b74SqlMembers, Part7b76SqlMembers] as const;
