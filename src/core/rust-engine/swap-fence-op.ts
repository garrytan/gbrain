/**
 * The engine swap's store fence (docs/guides/engine-swap.md#write-fence) as a whole operation (owner-ipc/whole-op.ts).
 * `gbrain engine swap` reaches the Rust store through the process that owns it (a `gbrain serve`, a shadow child), or
 * opens the store itself when no process does. Either way one store call reads, installs or accepts the fence marker,
 * so a long-lived owner never blocks the fence, and no second process opens the store beside its owner.
 *
 * The call writes one meta record straight through the store, not through the persistence journal, so it is sent to an
 * owner whether or not its hello reports `persistence_journal`. A remote caller is refused: only the trusted local CLI
 * runs a swap.
 */
import { callerIsRemote } from './owner-ipc/client.ts';
import { ownerIpcRefusal } from './owner-ipc/routes.ts';
import type { RustStore, SwapFenceMarker } from './store.ts';

/** `identity` reads the brain id of the open store (the engine swap binds its verification to it); the others are the fence marker's. */
export type SwapFenceOp = 'read' | 'install' | 'accept' | 'identity';

/** What `identity` answers. */
export interface SwapStoreIdentity { brain_id: string }

/**
 * What a fence call that names the brain it expects answers: the brain id of the store it ran on, and the marker. On a
 * store that holds another brain the marker is not read or written, and `marker` is null.
 */
export interface SwapFenceChecked { brain_id: string; marker: SwapFenceMarker | null }

const OPS: ReadonlySet<string> = new Set<SwapFenceOp>(['read', 'install', 'accept', 'identity']);

/**
 * Runs one fence call on the store `engine` owns. `engine` is the owner's engine: a `RustEngine` that holds the store.
 * With `expectBrainId`, the call reads the brain id of the same open store first and touches the marker only when it is
 * that brain (MIG-01): a store replaced at the path between two calls is never fenced or accepted.
 */
export async function engineSwapFence(
  engine: object, op: SwapFenceOp, runId: string, expectBrainId?: string,
): Promise<SwapFenceMarker | SwapStoreIdentity | SwapFenceChecked | null> {
  if (callerIsRemote()) throw ownerIpcRefusal('engineSwapFence', 'a remote caller may not fence the brain');
  if (!OPS.has(String(op))) throw new Error(`engineSwapFence: unknown op ${String(op)}`);
  // The open store, at once when there is one; a call that reaches an owner whose store is still opening waits for it.
  const served = engine as { openStore(member: string): RustStore; storeFor?(member: string, args?: unknown[]): Promise<RustStore> };
  let store: RustStore;
  try {
    store = served.openStore('engineSwapFence');
  } catch (error) {
    if (!served.storeFor) throw error;
    store = await served.storeFor('engineSwapFence');
  }
  const brainId = async (): Promise<string> => String((await store.brain.getBrainIdentity() as SwapStoreIdentity).brain_id);
  if (op === 'identity') return { brain_id: await brainId() };
  if (expectBrainId === undefined) return (await store.swapFence(op, String(runId))) ?? null;
  const held = await brainId();
  if (held !== String(expectBrainId)) return { brain_id: held, marker: null };
  return { brain_id: held, marker: (await store.swapFence(op, String(runId))) ?? null };
}
