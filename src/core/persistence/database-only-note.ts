/** What a write that no file holds tells the person who made it: `reason` is a clause, `what` the thing saved. */
export function databaseOnlyNote(reason: string, what: 'entry' | 'fact'): string {
  return `Saved in the database only: ${reason}, so gbrain doesn't write this ${what} to a file. Rebuilding the brain from its files would lose it; a database backup keeps it.`;
}
export const PRIVATE_ORIGIN_NOTE = databaseOnlyNote('it or the fact it corrects was taken from a private page, which this source keeps out of Git', 'fact');
