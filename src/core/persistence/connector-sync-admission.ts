/** What a managed connector sync settles before it takes a lease or admits a page (connector-sync.ts). */
import { opError } from '../ops/contract.ts';
import type { Action } from '../agent-output.ts';
import type { SyncOpts } from '../../commands/sync.ts';
import type { ConnectorKind } from './connector-kinds.ts';
import { yieldToEventLoop } from './journal.ts';

/** The next run of a connector source's sync: it resolves the recorded pending set before it sweeps. */
export function connectorSyncFix(sourceId: string, why: string): Action {
  return { argv: ['gbrain', 'sync', '--source', sourceId], consent: [], actor: 'agent', why, requires_exclusive: false };
}

export function assertConnectorSyncOptions(sourceId: string, connector: ConnectorKind, opts: SyncOpts): void {
  if (opts.dryRun || opts.skipFailed || opts.srcSubpath || opts.exclude?.length || opts.includeHidden?.length ||
      opts.includeGitignored || opts.workingTree || opts.strategy === 'code' || connector === 'google' && opts.githubItem) {
    throw opError('invalid_params', 'Managed connector sync does not support dry runs, Git file filters, or --skip-failed.',
      `Run gbrain sync --source ${sourceId} without --dry-run, --skip-failed, --src-subpath, --exclude, --include-hidden, --include-gitignored, --working-tree or --strategy code; a connector imports provider items, not Git files. Nothing was synced.`,
      { fix: connectorSyncFix(sourceId, 'The plain connector sync is the supported managed run; it keeps every pending-write and checkpoint guard.') });
  }
}

/**
 * A stop that came due while a page's preparation held the event loop fires here, before the page is admitted. Once a
 * second is enough: a hold long enough to lose a stop is longer, and each turn lets the owner's consumer read again.
 */
export class ConnectorStopCheck {
  private yieldedAt = Date.now();
  async pass(signal: AbortSignal): Promise<void> {
    if (Date.now() - this.yieldedAt >= 1_000) { await yieldToEventLoop(); this.yieldedAt = Date.now(); }
    signal.throwIfAborted();
  }
}
