/** The part 8 SQL facades, installed on both SQL engines next to the part 7b ones. */
import { Part883SqlMembers } from './part8-83-facade.ts';
import { Part56Carried83SqlMembers } from './part56-carried-83-facade.ts';

export const PART8_SQL_FACADES = [
  Part883SqlMembers,
  Part56Carried83SqlMembers,
] as const;
