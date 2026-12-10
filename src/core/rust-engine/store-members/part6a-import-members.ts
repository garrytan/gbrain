import { storeCall, type StoreMember } from './common.ts';

/** The chunker version on the source record, or null before the first stamp and for an unknown source. */
export const readSourceChunkerVersion: StoreMember<[sourceId: string], string | null> = (brain, sourceId) =>
  storeCall({ member: 'readSourceChunkerVersion', sourceId }, () => brain.readSourceChunkerVersion(sourceId));

/** Stamps the chunker version on the source record; an unknown source changes nothing. */
export const setSourceChunkerVersion: StoreMember<[sourceId: string, version: string], void> = async (brain, sourceId, version) => {
  await storeCall({ member: 'setSourceChunkerVersion', sourceId }, () => brain.setSourceChunkerVersion(sourceId, version));
};
