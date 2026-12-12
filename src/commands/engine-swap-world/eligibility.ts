/**
 * The access eligibility a swap run checks again before it publishes. The plan refuses a brain the Rust engine cannot serve
 * (gates.ts: folder rules, access tokens, OAuth clients, a remote MCP configuration), but the plan runs once, before the approval:
 * a token or client can be added while the checkpoint is written, and the config can gain `remote_mcp` while a run stands at
 * `fenced` or `verified`. The run asks again at every point before it publishes: before the drain, inside the transaction
 * that puts the write fence up (so a refusal rolls the fence back with it), and with the fence up before the final
 * verification and before the switch.
 */
import type { BrainEngine } from '../../core/engine.ts';
import type { EngineCapabilities } from '../../core/engine-capabilities.ts';
import type { ManagedRunGate } from '../../core/engine-swap/plan.ts';
import { loadConfigFileOnly } from '../../core/config.ts';
import { OperationError } from '../../core/ops/contract.ts';
import { blockerRefusal, swapBlockers, type SwapBlocker } from './gates.ts';

export interface EligibilityInputs { remoteMcpConfigured: boolean; rustServes?: EngineCapabilities }

/** Whether the config file names a remote MCP server now (read at each check, never kept from the plan). */
export function remoteMcpConfiguredNow(): boolean {
  return !!loadConfigFileOnly()?.remote_mcp;
}

/** The refusal for a remote MCP server found in the config file the switch is about to publish over. */
export function remoteMcpRefusal(): OperationError {
  return blockerRefusal({ reason: 'remote_access_unserved', detail: 'remote MCP configured in the config file' });
}

/** Throws the refusal for the first gate `engine` trips now. */
export async function assertStillEligible(engine: BrainEngine, inputs: EligibilityInputs): Promise<void> {
  const blockers = await swapBlockers(engine, inputs);
  if (blockers.length) throw blockerRefusal(blockers[0]!);
}

/** The managed-mode gate with the eligibility check after it, at every phase the gate runs. */
export function eligibleRunGate(gate: ManagedRunGate, inputs: () => EligibilityInputs): ManagedRunGate {
  return async (engine, phase) => {
    await gate(engine, phase);
    await assertStillEligible(engine, inputs());
  };
}

/** True for the refusal `blockerRefusal` makes (code, reason). */
export function eligibilityRefusal(error: unknown): error is OperationError & { reason: SwapBlocker['reason'] } {
  return error instanceof OperationError && error.code === 'engine_swap_refused'
    && (error.reason === 'folder_rules_unserved' || error.reason === 'remote_access_unserved' || error.reason === 'unsupported_partition_layout');
}
