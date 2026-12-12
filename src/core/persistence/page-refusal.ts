/**
 * The shared refusal shape of a refused page write, and the two read-only
 * fixes its suggestion offers (moved out of persistence/page-prepare.ts so
 * the edit view module can raise refusals without importing its parent;
 * page-prepare.ts re-exports both).
 */
import type { Action } from '../agent-output.ts';
import type { RegistryCode } from '../error-registry.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import type { WriteRequest } from './model.ts';

export const ownerStatusFix = (sourceId: string): Action => readFix(`Shows source ${sourceId}'s canonical owner with its pending, failed and recovering requests, read-only.`,
  { argv: ['gbrain', 'sources', 'writer', 'status', '--source', sourceId, '--json'] });
export const pageFix = (sourceId: string, slug: string): Action => readFix(`Shows page ${slug} in source ${sourceId} as it is now, with its revision.`,
  { argv: ['gbrain', 'get', '--source', sourceId, '--', slug], mcp: { tool: 'get_page', arguments: { slug, source_id: sourceId } } });

/**
 * A refused page request. The journal keeps only code and message, so the
 * suggestion stands alone: the cause and next step, then the request to
 * inspect before anything is resubmitted.
 */
export function pageRefusal(code: RegistryCode, message: string, row: WriteRequest, cause: string, fix?: Action): OperationError {
  return opError(code, message,
    `${cause} Request ${row.request_id} in source ${row.source_id} was refused; inspect it before resubmitting, and use a new request_id for any corrected write.`,
    { fix: fix ?? (row.principal_kind === 'local_cli'
      ? readFix(`Reads request ${row.request_id}'s durable receipt: its state and recorded error, read-only.`, { argv: ['gbrain', 'write-request', '--', row.request_id] })
      : ownerStatusFix(row.source_id)) });
}
