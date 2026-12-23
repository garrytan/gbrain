/**
 * #13156: what a merge puts, with the page's id and a colon, in front of the `content_hash` of the page it hides (persistence/twin-merge.ts `hideMergedHashes`),
 * so no live page has the same hash. A restore takes it off again, and a purge reads the hash without it.
 */
export const MERGED_HASH_PREFIX = 'merged:';

export const withoutMergedPrefix = (hash: string | null): string | null => hash?.replace(/^merged:\d+:/, '') ?? null;
