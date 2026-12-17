/**
 * A `POST /mcp` whose client hangs up before the answer has nobody waiting for it. For a read op that runs as an
 * aborted request (request-signal.ts), as a CLI-socket read already does: the Postgres engine sends none of its
 * remaining statements and frees its connections. So does an op that writes only for a local caller
 * (`remoteReadOnly`, think): a remote think also never starts, or stops, its model call. A write is never cancelled:
 * it was asked for, and it finishes whether or not anyone reads the receipt.
 */
import { withRequestSignal } from '../core/request-signal.ts';

/** Aborts when `res` closes without its response having been written out. */
export function clientDisconnectSignal(res: { once(event: 'close', fn: () => void): unknown; writableFinished: boolean }): AbortSignal {
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableFinished) controller.abort(new Error('client_disconnected')); });
  return controller.signal;
}

/** Runs one tool call, under the client's disconnect signal when the op only reads for a remote caller. */
export function withClientDisconnect<T>(
  op: { scope?: string; mutating?: boolean; remoteReadOnly?: boolean } | undefined,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return signal && op && op.scope === 'read' && (!op.mutating || op.remoteReadOnly === true) ? withRequestSignal(signal, fn) : fn();
}
