/** The part 8.6 SQL facades, installed on both SQL engines next to the part 7b ones. */
import { Part886SqlMembers } from './part8-86-facade.ts';

/** Re-exported so an engine installs the 7b and 8.6 facade lists from one import. */
export { PART7B_SQL_FACADES } from './part7b-facades.ts';

export const PART886_SQL_FACADES = [Part886SqlMembers] as const;
