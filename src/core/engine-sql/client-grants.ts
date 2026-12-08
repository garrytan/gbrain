import type {BrainEngine} from '../engine.ts';
type Raw=Pick<BrainEngine,'executeRaw'>;
const CLIENT_GRANT_SQL={source_archived_for_share:'SELECT archived FROM sources WHERE id = $1 FOR SHARE'};
export async function readSourceArchivedForShare(tx: Raw, id: string): Promise<boolean | null> {
  const [row] = await tx.executeRaw<{ archived: boolean }>(CLIENT_GRANT_SQL.source_archived_for_share, [id]);
  return row ? row.archived === true : null;
}
