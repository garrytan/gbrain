import type { RelationshipKey } from '../../link-relationships.ts';
import type { TwinMergeIds, TwinRelationshipMoves } from '../../engine-sql/twin-merge-moves.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

const pageId = (member: string, name: string, value: number): number => {
  if (!Number.isInteger(value)) refuseMember(member, `${name} is not an integer page id`);
  return value;
};

const keys = (rows: unknown): RelationshipKey[] => (rows as RelationshipKey[]).map(row => ({
  from_page_id: Number(row.from_page_id), to_page_id: Number(row.to_page_id), link_type: row.link_type,
}));

export const moveTwinRelationships: StoreMember<[ids: TwinMergeIds], TwinRelationshipMoves> = async (brain, ids) => {
  const sent = { twinId: pageId('moveTwinRelationships', 'twinId', ids.twinId), survivorId: pageId('moveTwinRelationships', 'survivorId', ids.survivorId) };
  const moved = await storeCall({ member: 'moveTwinRelationships' }, () => brain.moveTwinRelationships(sent)) as
    { before: unknown; after: unknown; linksMoved: unknown[]; transitionsMoved: number; deduplicated: number };
  return { before: keys(moved.before), after: keys(moved.after), linksMoved: moved.linksMoved.map(Number),
    transitionsMoved: Number(moved.transitionsMoved), deduplicated: Number(moved.deduplicated) };
};
