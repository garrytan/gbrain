import { relative, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { shellQuote } from '../agent-output.ts';
import { hostOperatorFix, recordRoute } from './held-reads.ts';
import type { WriteRequest } from './model.ts';
import { SYNC_HELD } from './pending-import.ts';
import { GIT_HOLD_OP, gitHoldFingerprint, gitHoldFix, readGitHold } from './sync-holds.ts';
import { heldFileMessage } from './verb-errors.ts';

/**
 * #5988: a drift or occupied-path refusal whose file sync holds names the hold
 * instead of reconciliation: the page stays read-only for put_page until the
 * file is repaired. Two point reads, only when the refusal already fires.
 */
export async function heldFileRefusal(engine: BrainEngine, row: Pick<WriteRequest, 'source_id' | 'slug'>, root: string, path: string,
  kind: 'drift' | 'occupied', remote: boolean): Promise<OperationError | null> {
  const incarnation = await (await engine.refreshStore()).sourceIncarnation(row.source_id);
  const source = incarnation === null ? null : { incarnation };
  const hold = source ? await readGitHold(engine, row.source_id, source.incarnation, relative(root, path).split(sep).join('/')) : null;
  if (!hold) return null;
  const effect = kind === 'drift' ? `page ${row.slug} keeps its last good revision and` : `page ${row.slug} does not exist yet and its path`;
  if (remote) {
    // Remote callers get the code and the host operator's command, never the held path or key.
    const error = opError('source_changed', heldFileMessage(kind, hold.code, { sourceId: row.source_id, incarnation: source!.incarnation }),
      `Sync holds this page's canonical file in source ${row.source_id} (${hold.code}${hold.meta.reason ? `, ${hold.meta.reason}` : ''}) because gbrain cannot import it, `
      + `so ${effect} is read-only for put_page until the brain host operator repairs the file; retrying this write refuses the same way. Relay the fix to the user, then submit the intended write with a new request_id. Neither copy was overwritten.`,
      { fix: hostOperatorFix([{ source_id: row.source_id, route: recordRoute(hold) }], `The canonical file of page ${row.slug} is held (${hold.code}): only the brain host operator can inspect and repair it.`) });
    if (kind === 'drift') error.detail = 'file_database_drift';
    error.reason = SYNC_HELD;
    return error;
  }
  const fix = gitHoldFix(hold);
  const where = [hold.meta.line !== undefined ? `line ${hold.meta.line}` : '', hold.meta.key ? `key "${hold.meta.key}"` : ''].filter(Boolean).join(', ');
  const error = opError('source_changed', heldFileMessage(kind, hold.code, { sourceId: row.source_id, incarnation: source!.incarnation }),
    `Sync holds ${hold.path} in source ${row.source_id} (${hold.code}${hold.meta.reason ? `, ${hold.meta.reason}` : ''}${where ? ` at ${where}` : ''}) because gbrain cannot import it, `
    + `so ${effect} is read-only for put_page until the file is repaired; retrying this write refuses the same way. `
    + `Repair the file first (${shellQuote(fix.argv ?? [])}: ${fix.why}), then submit the intended write with a new request_id. Neither copy was overwritten. `
    + `Hold row read: op ${GIT_HOLD_OP}, fingerprint ${gitHoldFingerprint(row.source_id, source!.incarnation, hold.path)}, held since ${hold.held_at}.`, { fix });
  if (kind === 'drift') error.detail = 'file_database_drift';
  error.reason = SYNC_HELD;
  return error;
}
