/** The part 8 SQL facades, installed on both SQL engines next to the part 7b ones. */
import { Part883SqlMembers } from './part8-83-facade.ts';
import { Part56Carried83SqlMembers } from './part56-carried-83-facade.ts';
import { Part887SqlMembers } from './part8-87-facade.ts';
import { Part56Carried87SqlMembers } from './part56-carried-87-facade.ts';
import { Part886SqlMembers } from './part8-86-facade.ts';
import { Part885SqlMembers } from './part8-85-facade.ts';
import { Part56Carried85SqlMembers } from './part56-carried-85-facade.ts';
import { Part56Carried85bSqlMembers } from './part56-carried-85b-facade.ts';
import { Part885bSqlMembers } from './part8-85b-facade.ts';
import { Part885cSqlMembers } from './part8-85c-facade.ts';

/** Re-exported so an engine installs the 7b and 8 facade lists from one import. */
export { PART7B_SQL_FACADES } from './part7b-facades.ts';

export const PART8_SQL_FACADES = [
  Part883SqlMembers,
  Part56Carried83SqlMembers,
  Part887SqlMembers,
  Part56Carried87SqlMembers,
  Part886SqlMembers,
  Part885SqlMembers,
  Part56Carried85SqlMembers,
  Part56Carried85bSqlMembers,
  Part885bSqlMembers,
  Part885cSqlMembers,
] as const;
