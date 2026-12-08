/**
 * Adds the typed reads that owner-holder resolution makes through the owner identity (the access members, the
 * Google sources and the owner's member links) to a hand-built mock engine, each answering "none". A mock that has an
 * executeRaw reaches that identity step, and master's resolveOwnerHolders reads these members there. A member the
 * mock already defines stays.
 */
const EMPTY_MEMBERS = [
  'readAccessMembers', 'listGoogleSourceMembers', 'listOwnerMemberLinks',
  'listSourceOwnerRecordRows', 'listSourceBoundMemberIds', 'listActiveDerivedOwnerEntities',
] as const;

export function withEmptyOwnerIdentityMembers<E extends object>(engine: E): E {
  const target = engine as Record<string, unknown>;
  for (const name of EMPTY_MEMBERS) {
    if (typeof target[name] !== 'function') target[name] = async () => [];
  }
  return engine;
}
