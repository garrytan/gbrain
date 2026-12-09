import type { BrainEngine } from '../engine.ts';
import type { WriteRequest } from '../persistence/model.ts';
type Raw = Pick<BrainEngine,'executeRaw'>;
const ADMITTED_ALL = 'SELECT * FROM persistence_requests WHERE principal_kind=$1 AND principal_id=$2 AND request_id=ANY($3::uuid[])';

const ADMITTED_COMMITTED = "SELECT * FROM persistence_requests WHERE principal_kind=$1 AND principal_id=$2 AND request_id=ANY($3::uuid[]) AND state='committed'";

export function readAdmittedWriteRequests(raw: Raw, principalKind: string, principalId: string, requestIds: readonly string[], committedOnly: boolean): Promise<WriteRequest[]> {
  return raw.executeRaw<WriteRequest>(committedOnly ? ADMITTED_COMMITTED : ADMITTED_ALL, [principalKind, principalId, [...requestIds]]);
}
