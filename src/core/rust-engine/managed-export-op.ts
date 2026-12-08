/**
 * The managed export of failback (docs/guides/engine-swap.md#failback, rust/docs/store/persistence.md "Export (failback)")
 * as a whole operation: one page of the managed-mode rows the Rust store holds natively, read from the store `engine`
 * holds. Failback needs the CLI process to own the Rust store (no other process serves it), so the call opens the store
 * through the engine as `engineSwapFence` does; it is not a BrainEngine member and no owner serves it over IPC.
 * A remote caller is refused: only the trusted local CLI runs a failback.
 */
import { callerIsRemote } from './owner-ipc/client.ts';
import { ownerIpcRefusal } from './owner-ipc/routes.ts';
import type { ManagedExportPage, RustStore } from './store.ts';

/** Reads one export page of `relation` after the cursor `after` (null for the first page), at most `limit` rows. */
export async function engineManagedExport(engine: object, relation: string, after: string | null, limit: number): Promise<ManagedExportPage> {
  if (callerIsRemote()) throw ownerIpcRefusal('engineManagedExport', 'a remote caller may not export managed rows');
  const served = engine as { openStore(member: string): RustStore; storeFor?(member: string, args?: unknown[]): Promise<RustStore> };
  let store: RustStore;
  try {
    store = served.openStore('engineManagedExport');
  } catch (error) {
    if (!served.storeFor) throw error;
    store = await served.storeFor('engineManagedExport');
  }
  return store.carryManagedExport(String(relation), after, limit);
}
