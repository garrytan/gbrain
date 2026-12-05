
import { resolve } from 'node:path';
import { OperationError } from '../../ops/contract.ts';
import { capabilityMissing } from '../errors.ts';
import { callerIsRemote, ownerConnectionFor, ownerRejoinFor, rustOwnerServesPersistence, untilCallEnds, type OwnerConnection } from './client.ts';
import { ownerGone, ownerIpcRefusal } from './routes.ts';

export type WholeOperationName =
  | 'importFromContent' | 'importFromFile' | 'importImageFile' | 'importManagedFiles' | 'snapshotStore' | 'snapshotStatus'
  | 'engineSwapFence';

/** Refuses a caller other than the trusted local CLI; its authority would not reach the owner. */
function refuseUntrustedCaller(name: string): void {
  if (callerIsRemote()) throw ownerIpcRefusal(name, 'a remote caller\'s whole operation is not sent to the brain owner');
}

/** The owner writes through its persistence journal; without it, a whole operation is refused before it is sent. */
function requireOwnerJournal(connection: OwnerConnection, name: string): void {
  if (NO_JOURNAL.has(name as WholeOperationName)) return;
  if (!rustOwnerServesPersistence(connection.hello.capabilities)) throw capabilityMissing('persistence_journal', name);
}

/** True when `engine` reaches its brain through another process (a client of the Rust brain's owner). */
export function isOwnerClient(engine: object): boolean {
  const connection = ownerConnectionFor(engine);
  return connection !== undefined && !connection.closed;
}

/** The argument positions (after the engine) that are file paths, made absolute before they are sent. */
const PATH_ARGS: Readonly<Record<WholeOperationName, readonly number[]>> = {
  importFromContent: [],
  importFromFile: [0],
  importImageFile: [0],
  importManagedFiles: [],
  snapshotStore: [0],
  snapshotStatus: [],
};

/** Whole operations that write nothing through the persistence journal (swap-fence-op.ts writes one meta record), so an
 * owner without `persistence_journal` serves them too. */
const NO_JOURNAL: ReadonlySet<WholeOperationName> = new Set<WholeOperationName>([]);

/**
 * Sends a whole operation to the owner, or returns undefined when `engine` is not an owner client (the caller then
 * runs it in process). The arguments are the operation's own, without the engine.
 */
export function forwardWholeOperation<T>(engine: object, name: WholeOperationName, args: unknown[]): Promise<T> | undefined {
  const connection = ownerConnectionFor(engine);
  if (!connection) return undefined;
  const rejoin = connection.closed ? ownerRejoinFor(connection) : undefined;
  // A connection that is still open is checked now; the one the election finds is checked when it is known.
  try { refuseUntrustedCaller(name); if (!rejoin) requireOwnerJournal(connection, name); }
  catch (error) { return Promise.reject(error); }
  const sent = args.slice();
  for (const at of PATH_ARGS[name]) if (typeof sent[at] === 'string') sent[at] = resolve(sent[at] as string);
  if (name === 'importManagedFiles' && Array.isArray(sent[0])) {
    sent[0] = (sent[0] as Array<{ filePath: string }>).map(file => ({ ...file, filePath: resolve(file.filePath) }));
  }
  if (!rejoin) return connection.request('fn', name, sent) as Promise<T>;
  // The owner has gone: run the election again. A new owner elsewhere takes the operation; when this process became
  // the owner it cannot run it from here, so it is not sent and the caller's retry runs it in process. An election
  // that fails for its own reason (a store that will not open, a disconnect that won) ends the operation with that
  // error, and a caller that cancels or passes its deadline during the election stops waiting at once.
  const elected = untilCallEnds(name, args, rejoin()).catch((error: unknown) => {
    if (!(error instanceof OperationError && error.code === 'owner_unavailable')) throw error;
  });
  return elected.then(() => {
    const next: OwnerConnection | undefined = ownerConnectionFor(engine);
    if (next && !next.closed) { requireOwnerJournal(next, name); return next.request('fn', name, sent) as Promise<T>; }
    throw ownerGone(name, connection.hello.pid, false);
  });
}
