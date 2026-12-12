/** The part 7b SQL facades, installed on both SQL engines next to the part 7a ones. */
import { Part7b71aSqlMembers } from './part7b-71a-facade.ts';
import { Part7b71bSqlMembers } from './part7b-71b-facade.ts';
import { Part7b72SqlMembers } from './part7b-72-facade.ts';
import { Part7b7375SqlMembers } from './part7b-7375-facade.ts';
import { Part7b74A1SqlMembers } from './part7b-74-a1-facade.ts';
import { Part7b74A2SqlMembers } from './part7b-74-a2-facade.ts';
import { Part7b74BSqlMembers } from './part7b-74-b-facade.ts';
import { Part7b74C1SqlMembers } from './part7b-74-c1-facade.ts';
import { Part7b74C2SqlMembers } from './part7b-74-c2-facade.ts';
import { Part7b74DSqlMembers } from './part7b-74-d-facade.ts';
import { Part7b76SqlMembers } from './part7b-76-facade.ts';

export const PART7B_SQL_FACADES = [Part7b71aSqlMembers, Part7b71bSqlMembers, Part7b72SqlMembers, Part7b7375SqlMembers, Part7b74A1SqlMembers, Part7b74A2SqlMembers, Part7b74BSqlMembers, Part7b74C1SqlMembers, Part7b74C2SqlMembers, Part7b74DSqlMembers, Part7b76SqlMembers] as const;
