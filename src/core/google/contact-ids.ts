import type { ContactData, LaterIds } from './types.ts';

/** What is here of a contact: nothing, a page that is gone or purged, a page, or a private one. */
export type Standing = 0 | 1 | 2 | 3;

/** What Google calls the contact now that had this ID here first. */
export const idAtGoogle = (later: LaterIds | undefined, first: string): string => later?.[first]?.at(-1) ?? first;

/**
 * Google can give a contact a new ID, for example when its email address is verified, and names the earlier ones only in the next list of changes.
 * The contact keeps the ID it had here first, so its page, its private mark and its purge stay its own. A new ID that was here already, also if its page
 * is gone or purged, stays a contact of its own. `standing`: of several earlier IDs the one with the highest counts, so news goes to a private page first.
 */
export async function withFirstIds(contacts: readonly ContactData[], noted: LaterIds | undefined, standing: (id: string) => Promise<Standing>): Promise<{ contacts: ContactData[]; later: LaterIds | undefined; isNew: boolean }> {
  const later: LaterIds = { ...noted }, firsts = new Map(Object.entries(later).flatMap(([first, ids]) => ids.map(id => [id, first] as const)));
  let isNew = false;
  for (const { resourceName: id, previousResourceNames: earlier = [], deleted } of contacts) {
    if (deleted) continue;
    const known = firsts.get(id) ?? (later[id] && id);
    if (known) {
      // Google can go back to an ID that it had before.
      if (idAtGoogle(later, known) === id) continue;
      later[known] = [...later[known]!.filter(was => was !== id), id];
      isNew = true;
      continue;
    }
    if (earlier.length === 0 || await standing(id) > 0) continue;
    // Several contacts can be one now.
    const from = earlier.map(was => firsts.get(was) ?? was), all = await Promise.all(from.map(standing)), best = from.filter((_, i) => all[i] === Math.max(...all));
    const first = best.find(was => later[was]) ?? best[0]!;
    later[first] = [...later[first] ?? [], id];
    firsts.set(id, first);
    isNew = true;
  }
  const first = (id: string) => firsts.get(id) ?? id;
  return {
    // An earlier ID is listed as deleted then, and the contact isn't.
    contacts: contacts.filter(c => !c.deleted || c.resourceName === idAtGoogle(later, first(c.resourceName))).map(c => firsts.has(c.resourceName) ? { ...c, resourceName: first(c.resourceName) } : c),
    later: isNew ? later : noted, isNew,
  };
}
