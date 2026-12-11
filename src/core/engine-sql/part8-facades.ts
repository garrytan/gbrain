/** The part 8 SQL facades, installed on both SQL engines next to the part 7b ones. */
import { Part883SqlMembers } from './part8-83-facade.ts';
import { Part56Carried83SqlMembers } from './part56-carried-83-facade.ts';

/** Re-exported so an engine installs the 7b and 8 facade lists from one import. */
export { PART7B_SQL_FACADES } from './part7b-facades.ts';

export const PART8_SQL_FACADES = [
  Part883SqlMembers,
  Part56Carried83SqlMembers,
] as const;
