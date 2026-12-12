/** Part 7b (7.5 page scans): the Rust store adapters for the members in engine-members/part7b-7375-s.ts. */
import type { Part7b7375PageScansMembers } from '../../engine-members/part7b-7375-s.ts';
import { attributionPhase, type FailedWriteRow, type LegacyOriginPair, type OriginTwinGroupRow } from '../../engine-sql/part7b-7375-s.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof Part7b7375PageScansMembers> = Part7b7375PageScansMembers[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** The SQL helpers clamp a limit to at least 1; the store takes an unsigned 32-bit one. */
const limitOf = (member: string, limit: number): number => {
  if (!Number.isFinite(limit)) refuseMember(member, 'a limit that is not a finite number');
  return Math.min(Math.max(1, Math.floor(limit)), 0xffff_ffff);
};

export const countLiveFileBackedPages: Member<'countLiveFileBackedPages'> = async (brain, sourceId, opts) => {
  throwIfRequestAborted();
  return Number(await storeCall({ member: 'countLiveFileBackedPages', sourceId }, () => brain.countLiveFileBackedPages(sourceId, opts?.nonBlank === true)));
};

export const listOriginTwinGroups: Member<'listOriginTwinGroups'> = async (brain, sourceId, limit) => {
  const cap = limitOf('listOriginTwinGroups', limit);
  throwIfRequestAborted();
  const rows = await storeCall({ member: 'listOriginTwinGroups', sourceId }, () => brain.listOriginTwinGroups(sourceId, cap)) as OriginTwinGroupRow[];
  return rows.map(row => ({ source_path: row.source_path, ids: row.ids.map(Number), paths: [...row.paths] }));
};

export const listLegacyOriginPairs: Member<'listLegacyOriginPairs'> = async (brain, sourceId, prefix, limit) => {
  const cap = limitOf('listLegacyOriginPairs', limit);
  throwIfRequestAborted();
  const rows = await storeCall({ member: 'listLegacyOriginPairs', sourceId }, () => brain.listLegacyOriginPairs(sourceId, prefix, cap)) as LegacyOriginPair[];
  return rows.map(row => ({ legacy_id: Number(row.legacy_id), legacy_path: row.legacy_path, legacy_slug: row.legacy_slug, origin: row.origin }));
};

export const countSegmentedOriginPages: Member<'countSegmentedOriginPages'> = async (brain, sourceIds) => {
  throwIfRequestAborted();
  return Number(await storeCall({ member: 'countSegmentedOriginPages' }, () => brain.countSegmentedOriginPages([...sourceIds])));
};

export const listSegmentedSourcePageSlugs: Member<'listSegmentedSourcePageSlugs'> = (brain, sourceId) => {
  throwIfRequestAborted();
  return storeCall({ member: 'listSegmentedSourcePageSlugs', sourceId }, () => brain.listSegmentedPageSlugs(sourceId)) as Promise<string[]>;
};

export const countUnfilledAttribution: Member<'countUnfilledAttribution'> = async (brain, table, sourceIds) => {
  attributionPhase(table);
  throwIfRequestAborted();
  return Number(await storeCall({ member: 'countUnfilledAttribution' }, () => brain.countUnfilledAttribution(table, [...sourceIds])));
};

export const listProvenAttributionTargets: Member<'listProvenAttributionTargets'> = async (brain, table, sourceIds) => {
  attributionPhase(table);
  throwIfRequestAborted();
  return (await storeCall({ member: 'listProvenAttributionTargets' }, () => brain.listProvenAttributionTargets(table, [...sourceIds])) as Array<number | string>).map(Number);
};

export const listFailedWriteRequests: Member<'listFailedWriteRequests'> = async (brain, sourceIds, query) => {
  throwIfRequestAborted();
  return await storeCall({ member: 'listFailedWriteRequests' }, () => brain.listFailedWriteRequests([...sourceIds], [...query.replayable],
    query.factsMovedMessages ? [...query.factsMovedMessages] : null, query.id ?? null)) as FailedWriteRow[];
};

/** The store keeps no `page_readers` column: it derives a page's readers from its frontmatter on every read (as deriveAccessReaders answers), so stored and named readers cannot differ: none. */
export const listAccessReaderDrift: Member<'listAccessReaderDrift'> = async (brain, sourceIds) => {
  throwIfRequestAborted();
  await storeCall({ member: 'listAccessReaderDrift' }, () => brain.pingStoreWith([...sourceIds], false));
  return [];
};

/** The store answers the sources that exist, in byte order of id; source ids are lowercase ASCII, so that is the SQL order. */
export const listSourceIncarnations: Member<'listSourceIncarnations'> = async (brain, sourceIds) => {
  throwIfRequestAborted();
  return await storeCall({ member: 'listSourceIncarnations' }, () => brain.listSourceIncarnations({ sourceIds: [...sourceIds] })) as Array<{ id: string; incarnation: string }>;
};
