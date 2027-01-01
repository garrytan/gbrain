import type { ContactData, LaterIds } from './types.ts';

/** What Google calls the contact now that had this ID here first. */
export const idAtGoogle = (later: LaterIds | undefined, first: string): string => later?.[first]?.at(-1) ?? first;

/**
 * Google can give a contact a new ID, for example when its email address is verified, and names the earlier ones only in the next list of changes.
 * The contact keeps the ID it had here first, so its page, its private mark and its purge stay its own. `hasPage`: whether a contact with this ID has
 * a page already. A new ID that has one stays a contact of its own.
 */
export async function withFirstIds(contacts: readonly ContactData[], known: LaterIds | undefined, hasPage: (id: string) => Promise<boolean>): Promise<{ contacts: ContactData[]; later: LaterIds | undefined; isNew: boolean }> {
  const later: LaterIds = { ...known }, firsts = new Map(Object.entries(later).flatMap(([first, ids]) => ids.map(id => [id, first] as const)));
  let isNew = false;
  for (const { resourceName: id, previousResourceNames: earlier = [], deleted } of contacts) {
    if (deleted || earlier.length === 0 || firsts.has(id) || later[id] || await hasPage(id)) continue;
    let first = earlier.map(was => firsts.get(was) ?? (later[was] && was)).find(Boolean);
    for (const was of earlier) if (!first && await hasPage(was)) first = was;
    first ??= earlier[0]!;
    later[first] = [...later[first] ?? [], id];
    firsts.set(id, first);
    isNew = true;
  }
  const first = (id: string) => firsts.get(id) ?? id;
  return {
    // An earlier ID is listed as deleted then, and the contact isn't.
    contacts: contacts.filter(c => !c.deleted || c.resourceName === idAtGoogle(later, first(c.resourceName))).map(c => firsts.has(c.resourceName) ? { ...c, resourceName: first(c.resourceName) } : c),
    later: isNew ? later : known, isNew,
  };
}
