/**
 * The engine swap run's brain server probe token (engine-swap/probe-token.ts) as a whole operation
 * (owner-ipc/whole-op.ts). The run mints the token after the final check and before it fences the Rust store, and a
 * resumed run mints it again with its fence already up, so the mint and the removal run as the swap run (swap-run.ts),
 * whose own writes the fence lets through. The mark
 * stays in the process that runs the call, so a client of the store's owner (a `gbrain serve`, a shadow child) sends
 * the whole call to the owner, which runs it as the run on its own engine.
 *
 * Only the swap run reaches it: a remote caller is refused, the owner refuses it from a network connection
 * (owner-ipc/server.ts), and a mint is refused while another run's fence stands or once this run accepted its probe.
 * The token value comes back
 * on the owner's local socket only and is never logged.
 */
import { callerIsRemote } from './owner-ipc/client.ts';
import { ownerIpcRefusal } from './owner-ipc/routes.ts';
import type { RustStore } from './store.ts';
import type { BrainEngine } from '../engine.ts';
import { mintProbeTokenOn, removeProbeTokens } from '../engine-swap/probe-token.ts';
import { withSwapRun } from './swap-run.ts';

export type SwapProbeTokenOp = 'mint' | 'remove';

const NAME = 'engineSwapProbeToken';

/** The open store of the owner's engine, waiting for it when the owner is still opening it. */
async function ownerStore(engine: object): Promise<RustStore> {
  const served = engine as { openStore(member: string): RustStore; storeFor?(member: string, args?: unknown[]): Promise<RustStore> };
  try {
    return served.openStore(NAME);
  } catch (error) {
    if (!served.storeFor) throw error;
    return await served.storeFor(NAME);
  }
}

/**
 * Mints (after removing any token an earlier attempt of the run left) or removes the run's probe token on the store
 * `engine` owns. `expiresAt` (epoch ms) is the token's expiry backstop; a mint needs it.
 */
export async function engineSwapProbeToken(engine: object, op: SwapProbeTokenOp, runId: string, expiresAt?: number): Promise<{ token: string } | null> {
  if (callerIsRemote()) throw ownerIpcRefusal(NAME, 'a remote caller may not create or remove the swap run\'s token');
  if (op !== 'mint' && op !== 'remove') throw new Error(`${NAME}: unknown op ${String(op)}`);
  const run = String(runId);
  const brain = engine as BrainEngine;
  if (op === 'remove') {
    await withSwapRun(run, () => removeProbeTokens(brain, run));
    return null;
  }
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) throw new Error(`${NAME}: a mint needs its expiry time`);
  // An unfenced store, or one an earlier run accepted, takes the mint the run makes before its own fence; this run's
  // live fence takes the mint of a resumed run. Another run's live fence, or this run's accepted probe, refuses it.
  const marker = await (await ownerStore(engine)).swapFence('read', run);
  if (marker?.state === 'fenced' && marker.run_id !== run) {
    throw new Error(`${NAME}: the Rust store is fenced for another swap run (${marker.run_id}), so the probe token of the swap run ${run} is not created`);
  }
  if (marker?.state === 'accepted' && marker.run_id === run) {
    throw new Error(`${NAME}: the swap run ${run} already accepted its probe, so its probe token is not created`);
  }
  return await withSwapRun(run, () => mintProbeTokenOn(brain, run, expiresAt));
}
