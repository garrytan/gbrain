/** Operation-local owner access for failback. No credential or role is created or changed here. */
import type { BrainEngine } from '../engine.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { callerAccessRecord } from '../search/private-visibility.ts';
import { callerIsRemote } from '../rust-engine/owner-ipc/client.ts';
import { failbackDatabaseIdentity, verifyFailbackDatabaseOwner } from '../engine-sql/managed-failback-sql.ts';

export interface OwnerPrimary { engine: BrainEngine; close(): Promise<void> }
export interface FailbackOwnerDeps {
  primary: BrainEngine;
  rust: BrainEngine;
  /** Trusted host adapter only: opens the owner's existing configured credential, never request data. */
  openOwnerPrimary?: () => Promise<OwnerPrimary>;
}

/** No caller record means the trusted local CLI; a remote/member scope never inherits that authority. */
export function assertFailbackOwner(): void {
  const caller = callerAccessRecord();
  if (callerIsRemote() || (caller && (!caller.owner || caller.audience !== null || caller.actor || caller.applyRemoteReadPolicy))) {
    throw opError('permission_denied', 'Only the brain owner on the brain host can start failback. Nothing was read.',
      'Run failback from the brain owner’s local CLI.');
  }
}

const ownerRequired = () => opError('permission_denied',
  'Failback needs the existing configured database-owner credential. No restricted-role fallback is allowed.',
  'Run failback with the brain owner’s existing configuration. No role or credential was changed.');

async function verifyOwner(engine: BrainEngine): Promise<void> {
  if (engine.kind === 'postgres') {
    if (!await verifyFailbackDatabaseOwner(engine)) throw ownerRequired();
  } else if (engine.kind === 'rust' && (engine as unknown as { ownerRole?: string }).ownerRole !== 'owner') {
    throw ownerRequired();
  }
  // PGLite has no role switching: its exclusive local connection owns the database by construction.
}

/** Checks authority before opening anything; confines elevated reads to this call and closes a separately opened owner. */
export async function withFailbackOwner<D extends FailbackOwnerDeps, T>(deps: D, fn: (owned: D) => Promise<T>): Promise<T> {
  assertFailbackOwner();
  let opened: OwnerPrimary | undefined;
  try {
    opened = await deps.openOwnerPrimary?.();
    const primary = opened?.engine ?? deps.primary;
    if (primary.kind !== deps.primary.kind) throw ownerRequired();
    await verifyOwner(primary);
    if (opened && primary.kind === 'postgres' && await failbackDatabaseIdentity(primary) !== await failbackDatabaseIdentity(deps.primary)) throw ownerRequired();
    if (deps.rust.kind === 'rust') await verifyOwner(deps.rust);
    return await fn({ ...deps, primary, openOwnerPrimary: undefined });
  } catch (error) {
    // An owner query error can contain row values or SQL parameters. Never return its cause, detail or stack.
    if (deps.openOwnerPrimary || !(error instanceof OperationError)) throw ownerRequired();
    throw error;
  } finally {
    await opened?.close().catch(() => undefined);
  }
}
