import type { RevivalPageRow } from '../../engine-sql/write-guards.ts';
import { storeCall, type StoreMember } from './common.ts';
export const listRevivalPages: StoreMember<[slug: string, sourceId: string | null], RevivalPageRow[]> = async (brain, slug, sourceId) =>
  ((await storeCall({ member: 'listRevivalPages', slug, sourceId: sourceId ?? undefined }, () => brain.listRevivalPages(slug, sourceId))) as Array<{ id: number; source_id: string }>)
    .map(row => ({ id: Number(row.id), source_id: row.source_id }));

export const hasSegmentStorage: StoreMember<[], boolean> = (brain) => storeCall({ member: 'hasSegmentStorage' }, () => brain.hasSegmentStorage());
