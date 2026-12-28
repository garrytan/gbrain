import type {BrainEngine} from '../engine.ts';
type Raw=Pick<BrainEngine,'executeRaw'>;
export const READ_SHARED_OWNER_MEMBER_KEY = 'access.owner_member';

export const READ_SHARED_SOURCE_ROWS_SQL = `
    SELECT s.id, s.config,
      (COALESCE(s.config->>'guest' = 'true', false) OR EXISTS (SELECT 1 FROM guest_sources gs WHERE gs.source_id = s.id)) AS guest,
      ARRAY(SELECT ms.member_id FROM access_member_sources ms WHERE ms.source_id = s.id ORDER BY ms.member_id) AS owners,
      (SELECT btrim(c.value) FROM config c WHERE c.key = $1) AS owner_member
    FROM sources s WHERE s.archived IS NOT TRUE ORDER BY s.id COLLATE "C"`;

export type ReadSharedSourceRow = {
  id: unknown;
  config: unknown;
  guest: unknown;
  owners: unknown;
  owner_member: unknown;
};

export async function readSharedSourceRows(tx: Raw): Promise<ReadSharedSourceRow[]> {
  return tx.executeRaw<ReadSharedSourceRow>(READ_SHARED_SOURCE_ROWS_SQL, [READ_SHARED_OWNER_MEMBER_KEY]);
}
