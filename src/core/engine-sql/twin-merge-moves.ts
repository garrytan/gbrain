import type { BrainEngine } from '../engine.ts';
import type { RelationshipKey } from '../link-relationships.ts';
import { twinLinkLosersStatement, twinMoveRowsStatement, twinTransitionLosersStatement } from './repair-page-scans.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** The twin and the page that replaces it. */
export interface TwinMergeIds { twinId: number; survivorId: number }

/** What `moveTwinRelationships` did: the relationship keys of the twin before and of the survivor after, the moved link ids, the moved transition count and the dropped duplicates. */
export interface TwinRelationshipMoves { before: RelationshipKey[]; after: RelationshipKey[]; linksMoved: number[]; transitionsMoved: number; deduplicated: number }

const RELATIONSHIP_KEYS_SQL = {
  links: `SELECT DISTINCT from_page_id, to_page_id, link_type FROM links
    WHERE from_page_id=ANY($1::int[]) OR to_page_id=ANY($1::int[])`,
  link_transitions: `SELECT DISTINCT from_page_id, to_page_id, link_type FROM link_transitions
    WHERE from_page_id=ANY($1::int[]) OR to_page_id=ANY($1::int[])`,
} as const;

async function relationshipKeys(exec: Raw, table: 'links' | 'link_transitions', pageId: number): Promise<RelationshipKey[]> {
  return (await exec.executeRaw<RelationshipKey>(RELATIONSHIP_KEYS_SQL[table], [[pageId]]))
    .map(row => ({ from_page_id: Number(row.from_page_id), to_page_id: Number(row.to_page_id), link_type: row.link_type }));
}

/**
 * Moves the twin's links and link transitions in every role onto the survivor: a row that would land on another row's
 * key is dropped first (the merge's conflict check refuses before this when such a row is distinct evidence), rows
 * between the pair stay. Run it in the merge's transaction with both page keys held.
 */
export async function moveTwinRelationships(exec: Raw, ids: TwinMergeIds): Promise<TwinRelationshipMoves> {
  const { twinId, survivorId } = ids;
  const before = [...await relationshipKeys(exec, 'links', twinId), ...await relationshipKeys(exec, 'link_transitions', twinId)];
  const linkLosersSql = twinLinkLosersStatement(twinId, survivorId);
  const transitionLosersSql = twinTransitionLosersStatement(twinId, survivorId);
  const linkLosers = (await exec.executeRaw<{ id: number }>(linkLosersSql.text, linkLosersSql.params)).map(row => Number(row.id));
  const transitionLosers = (await exec.executeRaw<{ id: number }>(transitionLosersSql.text, transitionLosersSql.params)).map(row => Number(row.id));
  if (linkLosers.length) await exec.executeRaw('DELETE FROM links WHERE id=ANY($1::int[])', [linkLosers]);
  if (transitionLosers.length) await exec.executeRaw('DELETE FROM link_transitions WHERE id=ANY($1::bigint[])', [transitionLosers]);
  const moveLinksSql = twinMoveRowsStatement('links', twinId, survivorId);
  const linksMoved = (await exec.executeRaw<{ id: number }>(moveLinksSql.text, moveLinksSql.params)).map(row => Number(row.id));
  const moveTransitionsSql = twinMoveRowsStatement('link_transitions', twinId, survivorId);
  const transitionsMoved = (await exec.executeRaw(moveTransitionsSql.text, moveTransitionsSql.params)).length;
  const after = [...await relationshipKeys(exec, 'links', survivorId), ...await relationshipKeys(exec, 'link_transitions', survivorId)];
  return { before, after, linksMoved, transitionsMoved, deduplicated: linkLosers.length + transitionLosers.length };
}
